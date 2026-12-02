import { z } from 'zod';

import { normalizeAuthorName } from './author-normalization';
import { isbn10Schema, isbn13Schema, optionalTextSchema } from './manual-book.types';

export const catalogBookIdSchema = z.string().uuid();

export const catalogBookUpdateSchema = z.object({
  title: z.string().trim().min(1, 'title must not be blank.').max(500).optional(),
  authors: z.array(z.string().trim().min(1, 'author names must not be blank.').max(255)).min(1).max(20).optional(),
  publisher: optionalTextSchema(255),
  isbn10: isbn10Schema.optional(),
  isbn13: isbn13Schema.optional(),
  publishedDate: optionalTextSchema(32),
  publishedYear: z.number().int().min(1000).max(new Date().getFullYear() + 1).nullable().optional(),
  pageCount: z.number().int().min(1).max(2_147_483_647).nullable().optional(),
  description: optionalTextSchema(20_000),
}).strict().superRefine((value, ctx) => {
  if (Object.keys(value).length === 0) {
    ctx.addIssue({ code: 'custom', message: 'At least one catalog field is required.' });
  }

  if (value.authors !== undefined) {
    const seen = new Set<string>();
    value.authors.forEach((author, index) => {
      const key = normalizeAuthorName(author);
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['authors', index], message: 'Duplicate author name.' });
      seen.add(key);
    });
  }

  if (value.publishedDate && value.publishedYear != null) {
    const dateYear = value.publishedDate.match(/^(\d{4})/u)?.[1];
    if (dateYear && Number(dateYear) !== value.publishedYear) {
      ctx.addIssue({ code: 'custom', path: ['publishedYear'], message: 'publishedYear must match the year in publishedDate.' });
    }
  }
});

export type CatalogBookUpdateInput = z.infer<typeof catalogBookUpdateSchema>;
