import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';

import { errorHandler } from '../../middlewares/error.middleware';
import type { BookSearchResult } from '../book-discovery/book-discovery.types';
import { createImportBookService } from './import-book.service';
import { createBooksRouter } from './books.routes';

const providerBook: BookSearchResult = {
  source: 'google-books', externalId: 'volume-123', title: 'A Test Edition', authors: ['A. Writer'],
  publisher: 'Press', description: null, coverUrl: null, isbn10: null, isbn13: null,
  publishedDate: '2020', publishedYear: 2020, pageCount: 120, language: 'en', edition: 'Paperback',
};

function mockDatabase(existing: unknown = null) {
  const saved = { id: 'db-book-id', source: 'GOOGLE_BOOKS', externalId: 'volume-123' };
  const tx = {
    author: {
      createMany: async () => ({ count: 1 }),
      findMany: async () => [{ id: 'author-id', name: 'A. Writer', normalizedName: 'a writer' }],
    },
    book: { create: async () => saved },
  };
  return {
    saved,
    book: { findUnique: async () => existing },
    $transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  };
}

test('import service persists verified provider metadata and returns the catalog ID', async () => {
  const database = mockDatabase();
  let requestedId = '';
  const service = createImportBookService(database as never, async (_source, externalId) => {
    requestedId = externalId;
    return providerBook;
  });
  const result = await service({ source: 'google-books', externalId: 'volume-123' });
  assert.equal(requestedId, 'volume-123');
  assert.equal(result.created, true);
  assert.equal((result.book as { id: string }).id, 'db-book-id');
});

test('import service reuses an existing source and external ID without calling the provider', async () => {
  const existing = { id: 'existing-id', source: 'GOOGLE_BOOKS', externalId: 'volume-123' };
  const database = mockDatabase(existing);
  const service = createImportBookService(database as never, async () => {
    throw new Error('Provider should not be queried for an existing identity.');
  });
  const result = await service({ source: 'google-books', externalId: 'volume-123' });
  assert.equal(result.created, false);
  assert.equal(result.book, existing);
});

test('import endpoint validates input and returns the standard catalog response', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/books', createBooksRouter(async () => ({ book: {}, created: false }), async (input) => ({
    book: { id: 'catalog-id', source: input.source, externalId: input.externalId }, created: true,
  })));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/api/books/import`;
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'open-library', externalId: '/books/OL1M' }),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      success: true, data: { id: 'catalog-id', source: 'open-library', externalId: '/books/OL1M' },
    });
    const invalid = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'manual', externalId: 'abc' }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
    await new Promise<void>((resolve) => server.once('close', resolve));
  }
});
