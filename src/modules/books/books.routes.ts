import { Router } from 'express';
import type { RequestHandler } from 'express';

import { requireAuth } from '../auth/auth.middleware';
import { createManualBook } from './manual-book.service';
import { manualBookSchema, type ManualBookInput } from './manual-book.types';
import { importBookSchema, type ImportBookInput } from './import-book.types';
import { importProviderBook } from './import-book.service';
import { updateCatalogBook } from './catalog-book.service';
import { catalogBookIdSchema, catalogBookUpdateSchema, type CatalogBookUpdateInput } from './catalog-book.types';

interface ManualBookResult { book: unknown; created: boolean }
type ManualBookCreator = (input: ManualBookInput) => Promise<ManualBookResult>;
type ProviderBookImporter = (input: ImportBookInput) => Promise<ManualBookResult>;
type CatalogBookUpdater = (bookId: string, input: CatalogBookUpdateInput) => Promise<unknown>;

export function createBooksRouter(
  createBook: ManualBookCreator = createManualBook,
  importBook: ProviderBookImporter = importProviderBook,
  updateBook: CatalogBookUpdater = updateCatalogBook,
  authenticate: RequestHandler = requireAuth,
): Router {
  const router = Router();
  router.post('/manual', async (req, res, next) => {
    try {
      const input = manualBookSchema.parse(req.body);
      const result = await createBook(input);
      res.status(result.created ? 201 : 200).json({ success: true, data: result.book });
    } catch (error) {
      next(error);
    }
  });
  router.post('/import', async (req, res, next) => {
    try {
      const result = await importBook(importBookSchema.parse(req.body));
      res.status(result.created ? 201 : 200).json({ success: true, data: result.book });
    } catch (error) {
      next(error);
    }
  });
  router.patch('/:bookId', authenticate, async (req, res, next) => {
    try {
      const bookId = catalogBookIdSchema.parse(req.params.bookId);
      const input = catalogBookUpdateSchema.parse(req.body);
      const book = await updateBook(bookId, input);
      res.status(200).json({ success: true, data: book });
    } catch (error) {
      next(error);
    }
  });
  return router;
}

export const booksRouter = createBooksRouter();
