import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express, { type RequestHandler } from 'express';

import { errorHandler } from '../../middlewares/error.middleware';
import { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../generated/prisma/client';
import { AppError } from '../../utils/app-error';
import { createBooksRouter } from './books.routes';
import { createCatalogBookService } from './catalog-book.service';
import { catalogBookUpdateSchema } from './catalog-book.types';

const bookId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

type TestAuthor = { id: string; name: string; normalizedName: string };
type TestBook = {
  id: string;
  title: string;
  publisher: string | null;
  isbn10: string | null;
  isbn13: string | null;
  publishedDate: string | null;
  publishedYear: number | null;
  pageCount: number | null;
  description: string | null;
};

function fakeDatabase(seed: {
  book?: Partial<TestBook>;
  authors?: TestAuthor[];
  links?: Array<{ authorId: string; position: number }>;
  updateError?: Error;
} = {}) {
  const book: TestBook = {
    id: bookId,
    title: 'Original title',
    publisher: 'Original publisher',
    isbn10: null,
    isbn13: null,
    publishedDate: '2000-01-01',
    publishedYear: 2000,
    pageCount: 300,
    description: 'Original description',
    ...seed.book,
  };
  const authors = new Map((seed.authors ?? []).map((author) => [author.normalizedName, author]));
  const links = [...(seed.links ?? [])];
  let transactionCount = 0;

  function hydratedBook() {
    return {
      ...book,
      authors: links
        .slice()
        .sort((left, right) => left.position - right.position)
        .map((link) => ({
          position: link.position,
          author: [...authors.values()].find((author) => author.id === link.authorId),
        })),
    };
  }

  const tx = {
    book: {
      findUnique: async ({ where }: { where: { id: string } }) => where.id === book.id ? hydratedBook() : null,
      update: async ({ where, data }: { where: { id: string }; data: Partial<TestBook> }) => {
        if (seed.updateError) throw seed.updateError;
        if (where.id !== book.id) throw new Error('Unexpected book ID.');
        Object.assign(book, data);
        return hydratedBook();
      },
    },
    author: {
      createMany: async ({ data }: { data: Array<{ name: string; normalizedName: string }> }) => {
        for (const author of data) {
          if (!authors.has(author.normalizedName)) {
            authors.set(author.normalizedName, { ...author, id: `author-${author.normalizedName}` });
          }
        }
        return { count: data.length };
      },
      findMany: async ({ where }: { where: { normalizedName: { in: string[] } } }) =>
        [...authors.values()].filter((author) => where.normalizedName.in.includes(author.normalizedName)),
    },
    bookAuthor: {
      deleteMany: async ({ where }: { where: { bookId: string } }) => {
        if (where.bookId === book.id) links.splice(0, links.length);
        return { count: 1 };
      },
      createMany: async ({ data }: { data: Array<{ bookId: string; authorId: string; position: number }> }) => {
        links.push(...data.map(({ authorId, position }) => ({ authorId, position })));
        return { count: data.length };
      },
    },
  };
  const database = {
    $transaction: async <T>(run: (transaction: typeof tx) => Promise<T>) => {
      transactionCount += 1;
      return run(tx);
    },
  } as unknown as PrismaClient;

  return { database, book, authors, links, hydratedBook, get transactionCount() { return transactionCount; } };
}

test('catalog update schema is strict, partial, validates ISBN and numbers, and rejects empty updates', () => {
  assert.equal(catalogBookUpdateSchema.safeParse({ title: 'Updated title' }).success, true);
  assert.equal(catalogBookUpdateSchema.safeParse({ publisher: null, description: null }).success, true);
  assert.equal(catalogBookUpdateSchema.safeParse({ isbn13: '9780306406157' }).success, true);
  assert.deepEqual(catalogBookUpdateSchema.parse({ title: 'Updated title' }), { title: 'Updated title' });
  assert.equal(catalogBookUpdateSchema.safeParse({ authors: ['Ada Lovelace', ' ada  lovelace '] }).success, false);
  assert.equal(catalogBookUpdateSchema.safeParse({ isbn13: '9780000000000' }).success, false);
  assert.equal(catalogBookUpdateSchema.safeParse({ pageCount: 0 }).success, false);
  assert.equal(catalogBookUpdateSchema.safeParse({ userId: bookId }).success, false);
  assert.equal(catalogBookUpdateSchema.safeParse({}).success, false);
});

test('catalog update changes only supplied fields and remains visible through existing library references', async () => {
  const state = fakeDatabase();
  const existingLibraryEntry = { bookId, book: state.book };
  const updated = await createCatalogBookService(state.database)(bookId, { title: 'Updated title' });

  assert.equal(state.transactionCount, 1);
  assert.equal(updated.title, 'Updated title');
  assert.equal(updated.publisher, 'Original publisher');
  assert.equal(existingLibraryEntry.book.title, 'Updated title');
});

test('catalog update replaces author relationships in order without renaming shared authors', async () => {
  const existingAuthor = { id: 'existing-author', name: 'Old Writer', normalizedName: 'old writer' };
  const state = fakeDatabase({
    authors: [existingAuthor],
    links: [{ authorId: existingAuthor.id, position: 0 }],
  });
  const updated = await createCatalogBookService(state.database)(bookId, {
    authors: ['Second Writer', 'First Writer'],
  });

  assert.deepEqual(updated.authors.map((link: { position: number; author: TestAuthor }) => [link.position, link.author.name]), [
    [0, 'Second Writer'],
    [1, 'First Writer'],
  ]);
  assert.deepEqual(state.authors.get('old writer'), existingAuthor);
});

test('catalog update clears nullable metadata when explicitly set to null', async () => {
  const state = fakeDatabase({
    book: { isbn10: '080442957X', isbn13: '9780306406157' },
  });
  const updated = await createCatalogBookService(state.database)(bookId, {
    publisher: null,
    isbn10: null,
    isbn13: null,
    publishedDate: null,
    publishedYear: null,
    pageCount: null,
    description: null,
  });

  assert.equal(updated.publisher, null);
  assert.equal(updated.isbn10, null);
  assert.equal(updated.isbn13, null);
  assert.equal(updated.publishedDate, null);
  assert.equal(updated.publishedYear, null);
  assert.equal(updated.pageCount, null);
  assert.equal(updated.description, null);
});

test('catalog update rejects duplicate ISBN conflicts and publication date/year mismatches', async () => {
  const duplicateError = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
  const conflictState = fakeDatabase({ updateError: duplicateError });
  await assert.rejects(createCatalogBookService(conflictState.database)(bookId, { isbn13: '9780306406157' }),
    (error: unknown) => error instanceof AppError && error.statusCode === 409 && error.code === 'BOOK_CONFLICT');

  const mismatchState = fakeDatabase();
  await assert.rejects(createCatalogBookService(mismatchState.database)(bookId, {
    publishedDate: '2001-01-01',
  }), (error: unknown) => error instanceof AppError && error.statusCode === 400);
});

test('catalog update returns not found for a missing book', async () => {
  const state = fakeDatabase();
  const otherBookId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await assert.rejects(createCatalogBookService(state.database)(otherBookId, { title: 'Updated' }),
    (error: unknown) => error instanceof AppError && error.statusCode === 404 && error.code === 'BOOK_NOT_FOUND');
});

test('PATCH catalog route authenticates requests and returns validation and update responses', async () => {
  const auth: RequestHandler = (req, _res, next) => {
    if (req.get('authorization') !== 'Bearer test-token') {
      next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required.'));
      return;
    }
    req.authUser = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: null, email: 'editor@example.com', avatar: null, createdAt: new Date() };
    next();
  };
  const app = express();
  app.use(express.json());
  app.use('/api/books', createBooksRouter(
    async () => ({ book: {}, created: false }),
    async () => ({ book: {}, created: false }),
    async (id, input) => ({ id, ...input }),
    auth,
  ));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/api/books/${bookId}`;
    const unauthenticated = await fetch(endpoint, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Updated title' }),
    });
    assert.equal(unauthenticated.status, 401);

    const invalid = await fetch(endpoint, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({}),
    });
    assert.equal(invalid.status, 400);

    const updated = await fetch(endpoint, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ title: 'Updated title' }),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), {
      success: true,
      data: { id: bookId, title: 'Updated title' },
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});
