import { Router } from 'express';

import { createManualBook } from './manual-book.service';
import { manualBookSchema, type ManualBookInput } from './manual-book.types';
import { importBookSchema, type ImportBookInput } from './import-book.types';
import { importProviderBook } from './import-book.service';

interface ManualBookResult { book: unknown; created: boolean }
type ManualBookCreator = (input: ManualBookInput) => Promise<ManualBookResult>;
type ProviderBookImporter = (input: ImportBookInput) => Promise<ManualBookResult>;

export function createBooksRouter(
  createBook: ManualBookCreator = createManualBook,
  importBook: ProviderBookImporter = importProviderBook,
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
  return router;
}

export const booksRouter = createBooksRouter();
