import { Buffer } from 'node:buffer';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL } from 'node:url';
import 'dotenv/config';

/* global AbortSignal, console, fetch */

const ROLE_ID = 'cld::role::folder::contributor';
const FOLDER_PREFIX = 'loreshelf/users';
const MAX_RESULTS = 500;
const MAX_RETRIES = 4;
const MAX_RETRY_WAIT_MS = 5 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 20 * 1_000;

class CloudinaryRequestError extends Error {
  constructor(method, path, status, retryable, retryDelayMs) {
    super(`Cloudinary ${method} ${path} failed${status ? ` (HTTP ${status})` : ''}.`);
    this.name = 'CloudinaryRequestError';
    this.retryable = retryable;
    this.retryDelayMs = retryDelayMs;
  }
}

class MigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MigrationError';
  }
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new MigrationError(`Missing required environment variable: ${name}.`);
  return value;
}

function retryDelayFromHeaders(headers, status) {
  const candidates = [
    headers.get('retry-after'),
    status === 420 || status === 429 ? headers.get('x-featureratelimit-reset') : null,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const seconds = Number(candidate);
    const delay = Number.isFinite(seconds)
      ? seconds * 1_000
      : Date.parse(candidate) - Date.now();
    if (!Number.isFinite(delay) || delay < 0) continue;
    if (delay > MAX_RETRY_WAIT_MS) return { retryable: false };
    return { retryable: true, retryDelayMs: delay };
  }

  return { retryable: true };
}

function isTransientStatus(status) {
  return status === 408 || status === 420 || status === 425 || status === 429 || status >= 500;
}

function backoffDelay(attempt) {
  return Math.min(8_000, 500 * (2 ** attempt)) + Math.floor(Math.random() * 250);
}

function buildAdminConfig() {
  const cloudName = requiredEnv('CLOUDINARY_CLOUD_NAME');
  const uploadApiKey = requiredEnv('CLOUDINARY_API_KEY');
  const adminApiKey = requiredEnv('CLOUDINARY_ADMIN_API_KEY');
  const adminApiSecret = requiredEnv('CLOUDINARY_ADMIN_API_SECRET');

  if (adminApiKey === uploadApiKey) {
    throw new MigrationError('CLOUDINARY_ADMIN_API_KEY must be separate from the backend upload API key.');
  }
  if (!/^[A-Za-z0-9_-]+$/u.test(cloudName)) {
    throw new MigrationError('CLOUDINARY_CLOUD_NAME contains unsupported characters.');
  }

  return { cloudName, uploadApiKey, adminApiKey, adminApiSecret };
}

async function requestJson(config, method, path, query, body) {
  const url = new URL(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}${path}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  }

  const headers = {
    authorization: `Basic ${Buffer.from(`${config.adminApiKey}:${config.adminApiSecret}`).toString('base64')}`,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CloudinaryRequestError(method, path, undefined, true);
  }

  if (!response.ok) {
    const transient = isTransientStatus(response.status);
    const retry = transient
      ? retryDelayFromHeaders(response.headers, response.status)
      : { retryable: false };
    throw new CloudinaryRequestError(
      method,
      path,
      response.status,
      transient && retry.retryable,
      retry.retryDelayMs,
    );
  }

  try {
    return await response.json();
  } catch {
    throw new MigrationError(`Cloudinary ${method} ${path} returned an invalid JSON response.`);
  }
}

async function getJson(config, path, query) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestJson(config, 'GET', path, query);
    } catch (error) {
      if (!(error instanceof CloudinaryRequestError) || !error.retryable || attempt >= MAX_RETRIES) {
        throw error;
      }
      await sleep(error.retryDelayMs ?? backoffDelay(attempt));
    }
  }
}

function folderPathForRequest(path) {
  return path
    ? `/folders/${path.split('/').map(encodeURIComponent).join('/')}`
    : '/folders';
}

async function listFolders(config, parentPath) {
  const path = folderPathForRequest(parentPath);
  const folders = [];
  const seenCursors = new Set();
  let nextCursor;

  do {
    const page = await getJson(config, path, {
      max_results: MAX_RESULTS,
      next_cursor: nextCursor,
    });

    if (!Array.isArray(page.folders)) {
      throw new MigrationError(`Cloudinary ${path} response did not contain a folders array.`);
    }

    for (const folder of page.folders) {
      if (
        typeof folder !== 'object' ||
        folder === null ||
        typeof folder.name !== 'string' ||
        typeof folder.path !== 'string'
      ) {
        throw new MigrationError(`Cloudinary ${path} returned a folder with an invalid shape.`);
      }
      folders.push(folder);
    }

    if (page.next_cursor === null || page.next_cursor === undefined || page.next_cursor === '') {
      nextCursor = undefined;
      continue;
    }
    if (typeof page.next_cursor !== 'string' || seenCursors.has(page.next_cursor)) {
      throw new MigrationError(`Cloudinary ${path} returned an invalid or repeated pagination cursor.`);
    }
    seenCursors.add(page.next_cursor);
    nextCursor = page.next_cursor;
  } while (nextCursor);

  return folders;
}

function exactFolder(folders, expectedPath) {
  const matches = folders.filter((folder) => folder.path === expectedPath);
  if (matches.length > 1) {
    throw new MigrationError(`Cloudinary returned multiple folders for the exact path ${expectedPath}.`);
  }
  return matches[0];
}

function validateCoverFolder(folder, expectedPath) {
  if (folder.path !== expectedPath || folder.name !== 'covers') {
    throw new MigrationError(`Refusing to use a folder that does not match the expected path ${expectedPath}.`);
  }
  if (typeof folder.external_id !== 'string' || !folder.external_id.trim()) {
    throw new MigrationError(`Cloudinary did not return an external_id for ${expectedPath}.`);
  }
}

async function enumerateCoverFolders(config) {
  const roots = await listFolders(config);
  if (!exactFolder(roots, 'loreshelf')) return [];

  const loreshelfChildren = await listFolders(config, 'loreshelf');
  if (!exactFolder(loreshelfChildren, FOLDER_PREFIX)) return [];

  const userFolders = await listFolders(config, FOLDER_PREFIX);
  const coverFolders = [];
  const seenPaths = new Set();
  const seenExternalIds = new Set();
  const userPathPattern = /^loreshelf\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

  for (const userFolder of userFolders) {
    const match = userFolder.path.match(userPathPattern);
    if (!match || userFolder.name !== match[1]) {
      throw new MigrationError(`Unexpected folder directly under ${FOLDER_PREFIX}: ${userFolder.path}. No permissions were changed.`);
    }

    const expectedPath = `${userFolder.path}/covers`;
    const children = await listFolders(config, userFolder.path);
    const covers = children.filter((folder) => folder.name === 'covers');
    for (const folder of covers) {
      validateCoverFolder(folder, expectedPath);
      if (seenPaths.has(folder.path)) {
        throw new MigrationError(`Cloudinary returned a duplicate folder path: ${folder.path}. No permissions were changed.`);
      }
      if (seenExternalIds.has(folder.external_id)) {
        throw new MigrationError(`Cloudinary returned a duplicate external_id for ${folder.path}. No permissions were changed.`);
      }
      seenPaths.add(folder.path);
      seenExternalIds.add(folder.external_id);
      coverFolders.push({ path: folder.path, externalId: folder.external_id });
    }
  }

  return coverFolders.sort((left, right) => left.path.localeCompare(right.path));
}

function exactDirectAssignment(sharedWith, folder, uploadApiKey) {
  return sharedWith.some((entry) =>
    entry?.type === 'apiKey' &&
    entry.id === uploadApiKey &&
    entry.folder_id === folder.externalId &&
    Array.isArray(entry.roles) &&
    entry.roles.some((role) => role?.id === ROLE_ID && role.inherited !== true));
}

async function hasDirectAssignment(config, folder) {
  const path = `/folder_operations/invite/${encodeURIComponent(folder.externalId)}`;
  const response = await getJson(config, path);
  if (!Array.isArray(response.shared_with)) {
    throw new MigrationError(`Cloudinary ${path} response did not contain a shared_with array.`);
  }
  return exactDirectAssignment(response.shared_with, folder, config.uploadApiKey);
}

async function verifyAssignment(config, folder) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await hasDirectAssignment(config, folder)) return true;
    if (attempt < 2) await sleep(500 * (attempt + 1));
  }
  return false;
}

async function applyAssignment(config, folder) {
  if (await hasDirectAssignment(config, folder)) return 'already_assigned';

  const path = `/folder_operations/invite/${encodeURIComponent(folder.externalId)}`;
  const body = {
    principal: { id: config.uploadApiKey, type: 'apiKey' },
    operation: 'add',
    roles: [ROLE_ID],
  };

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await requestJson(config, 'POST', path, undefined, body);
      if (response.success !== true) {
        throw new MigrationError(`Cloudinary did not confirm the role assignment for ${folder.path}.`);
      }
      if (await verifyAssignment(config, folder)) return 'assigned';
      throw new MigrationError(`Role assignment was not visible during verification for ${folder.path}.`);
    } catch (error) {
      if (error instanceof MigrationError) throw error;

      // Check whether a timed-out or rejected add actually took effect before retrying.
      if (await hasDirectAssignment(config, folder)) return 'assigned';
      if (!(error instanceof CloudinaryRequestError) || !error.retryable || attempt >= MAX_RETRIES) {
        throw error;
      }
      await sleep(error.retryDelayMs ?? backoffDelay(attempt));
    }
  }

  throw new MigrationError(`Could not assign the folder role to ${folder.path}.`);
}

function parseArguments(argv) {
  const unknown = argv.filter((argument) => argument !== '--apply' && argument !== '--help');
  if (unknown.length > 0) {
    throw new MigrationError(`Unknown argument: ${unknown[0]}. Use --help for usage.`);
  }
  if (argv.filter((argument) => argument === '--apply').length > 1) {
    throw new MigrationError('--apply may only be specified once.');
  }
  if (argv.includes('--help')) {
    console.log('Usage: npm run migrate:cloudinary-folder-permissions [-- --apply]');
    console.log('Default mode is dry-run; --apply performs and verifies assignments.');
    return { help: true, apply: false };
  }
  return { help: false, apply: argv.includes('--apply') };
}

function safeErrorMessage(error) {
  if (error instanceof CloudinaryRequestError || error instanceof MigrationError) return error.message;
  return 'Unexpected failure; error details were withheld to protect credentials.';
}

async function main() {
  const arguments_ = parseArguments(process.argv.slice(2));
  if (arguments_.help) return;

  const config = buildAdminConfig();
  const folders = await enumerateCoverFolders(config);
  const results = [];

  if (!arguments_.apply) {
    for (const folder of folders) {
      try {
        results.push({
          ...folder,
          status: await hasDirectAssignment(config, folder) ? 'already_assigned' : 'planned',
          permission: ROLE_ID,
        });
      } catch (error) {
        results.push({
          ...folder,
          status: 'failed',
          permission: ROLE_ID,
          error: safeErrorMessage(error),
        });
      }
    }
    const planned = results.filter((result) => result.status === 'planned').length;
    const alreadyAssigned = results.filter((result) => result.status === 'already_assigned').length;
    const failed = results.filter((result) => result.status === 'failed').length;
    console.log(JSON.stringify({
      mode: 'dry-run',
      target: 'configured backend upload API key (ID withheld)',
      permission: ROLE_ID,
      folders: results,
      summary: { discovered: folders.length, planned, alreadyAssigned, failed, changed: 0 },
    }, null, 2));
    if (failed > 0) process.exitCode = 1;
    return;
  }

  for (const folder of folders) {
    try {
      results.push({
        ...folder,
        status: await applyAssignment(config, folder),
        permission: ROLE_ID,
      });
    } catch (error) {
      results.push({
        ...folder,
        status: 'failed',
        permission: ROLE_ID,
        error: safeErrorMessage(error),
      });
    }
  }

  const assigned = results.filter((result) => result.status === 'assigned').length;
  const alreadyAssigned = results.filter((result) => result.status === 'already_assigned').length;
  const failed = results.filter((result) => result.status === 'failed').length;
  console.log(JSON.stringify({
    mode: 'apply',
    target: 'configured backend upload API key (ID withheld)',
    permission: ROLE_ID,
    folders: results,
    summary: { discovered: folders.length, assigned, alreadyAssigned, failed },
  }, null, 2));

  if (failed > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', error: safeErrorMessage(error) }));
  process.exitCode = 1;
}
