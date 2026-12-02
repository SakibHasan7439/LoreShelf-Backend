import { Prisma } from '../../generated/prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../utils/app-error';
import { normalizeAuthorDisplayName, normalizeAuthorName } from './author-normalization';
import type { CatalogBookUpdateInput } from './catalog-book.types';

const catalogBookInclude = {
  authors: {
    include: { author: true },
    orderBy: { position: 'asc' as const },
  },
} as const;

const catalogBookNotFound = () => new AppError(404, 'BOOK_NOT_FOUND', 'Catalog book not found.');

function isPrismaConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === 'P2002' || error.code === 'P2034');
}

export function createCatalogBookService(database = prisma) {
  return async function updateCatalogBook(bookId: string, input: CatalogBookUpdateInput) {
    try {
      return await database.$transaction(async (tx) => {
        const existing = await tx.book.findUnique({
          where: { id: bookId },
          include: catalogBookInclude,
        });
        if (!existing) throw catalogBookNotFound();

        const effectiveDate = input.publishedDate !== undefined ? input.publishedDate : existing.publishedDate;
        const effectiveYear = input.publishedYear !== undefined ? input.publishedYear : existing.publishedYear;
        const dateYear = effectiveDate?.match(/^(\d{4})/u)?.[1];
        if (dateYear && effectiveYear != null && Number(dateYear) !== effectiveYear) {
          throw new AppError(400, 'INVALID_BOOK_UPDATE', 'publishedYear must match the year in publishedDate.');
        }

        const data: Prisma.BookUpdateInput = {};
        if (input.title !== undefined) data.title = input.title;
        if (input.publisher !== undefined) data.publisher = input.publisher;
        if (input.isbn10 !== undefined) data.isbn10 = input.isbn10;
        if (input.isbn13 !== undefined) data.isbn13 = input.isbn13;
        if (input.publishedDate !== undefined) data.publishedDate = input.publishedDate;
        if (input.publishedYear !== undefined) data.publishedYear = input.publishedYear;
        if (input.pageCount !== undefined) data.pageCount = input.pageCount;
        if (input.description !== undefined) data.description = input.description;

        if (input.authors !== undefined) {
          const authorNames = input.authors.map(normalizeAuthorDisplayName);
          const normalizedNames = authorNames.map(normalizeAuthorName);
          await tx.author.createMany({
            data: authorNames.map((name, index) => ({
              name,
              normalizedName: normalizedNames[index]!,
            })),
            skipDuplicates: true,
          });
          const authors = await tx.author.findMany({
            where: { normalizedName: { in: normalizedNames } },
          });
          const authorsByName = new Map(authors.map((author) => [author.normalizedName, author]));
          const authorLinks = normalizedNames.map((name, position) => {
            const author = authorsByName.get(name);
            if (!author) throw new Error('Author creation failed.');
            return { bookId, authorId: author.id, position };
          });

          await tx.bookAuthor.deleteMany({ where: { bookId } });
          if (authorLinks.length > 0) {
            await tx.bookAuthor.createMany({ data: authorLinks });
          }
        }

        return tx.book.update({
          where: { id: bookId },
          data,
          include: catalogBookInclude,
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isPrismaConflict(error)) {
        throw new AppError(409, 'BOOK_CONFLICT', 'The catalog update conflicts with an existing book or concurrent update.');
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw catalogBookNotFound();
      }
      throw error;
    }
  };
}

export const updateCatalogBook = createCatalogBookService();
