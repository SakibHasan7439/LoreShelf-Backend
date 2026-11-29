import { Prisma } from '../../generated/prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../utils/app-error';
import { googleBooksProvider } from '../book-discovery/providers/google-books.provider';
import { openLibraryProvider } from '../book-discovery/providers/open-library.provider';
import type { BookSearchResult } from '../book-discovery/book-discovery.types';
import { normalizeAuthorDisplayName, normalizeAuthorName } from './author-normalization';
import { manualBookSchema } from './manual-book.types';
import type { ImportBookInput } from './import-book.types';

const providers = {
  'google-books': googleBooksProvider,
  'open-library': openLibraryProvider,
} as const;

export function createImportBookService(
  database = prisma,
  getProviderBook: (source: ImportBookInput['source'], externalId: string) => Promise<BookSearchResult | null> =
    (source, externalId) => providers[source].getById!(externalId),
) {
  return async (input: ImportBookInput) => {
    const source = input.source === 'google-books' ? 'GOOGLE_BOOKS' : 'OPEN_LIBRARY';
    const existing = await database.book.findUnique({
      where: { source_externalId: { source, externalId: input.externalId } },
      include: { authors: { include: { author: true }, orderBy: { position: 'asc' } } },
    });
    if (existing) return { book: existing, created: false };
    if (providers[input.source].enabled === false) {
      throw new AppError(503, 'BOOK_PROVIDER_UNAVAILABLE', 'The selected book provider is not configured.');
    }

    let metadata: BookSearchResult | null;
    try {
      metadata = await getProviderBook(input.source, input.externalId);
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 404) {
        throw new AppError(404, 'PROVIDER_BOOK_NOT_FOUND', 'The selected provider book could not be found.');
      }
      throw error;
    }
    if (!metadata || metadata.source !== input.source || metadata.externalId !== input.externalId) {
      throw new AppError(404, 'PROVIDER_BOOK_NOT_FOUND', 'The selected provider book could not be found.');
    }

    const validated = manualBookSchema.parse({
      title: metadata.title,
      authors: metadata.authors.length ? metadata.authors : ['Unknown author'],
      publisher: metadata.publisher,
      coverUrl: metadata.coverUrl,
      description: metadata.description,
      isbn10: metadata.isbn10,
      isbn13: metadata.isbn13,
      edition: metadata.edition,
      language: metadata.language,
      publishedYear: metadata.publishedYear,
    });
    const authorNames = metadata.authors.map(normalizeAuthorDisplayName);

    try {
      const book = await database.$transaction(async (tx) => {
        await tx.author.createMany({
          data: authorNames.map((name) => ({ name, normalizedName: normalizeAuthorName(name) })),
          skipDuplicates: true,
        });
        const authors = await tx.author.findMany({ where: { normalizedName: { in: authorNames.map(normalizeAuthorName) } } });
        const authorsByName = new Map(authors.map((author) => [author.normalizedName, author]));
        return tx.book.create({
          data: {
            title: validated.title,
            publisher: validated.publisher ?? null,
            coverUrl: validated.coverUrl ?? null,
            description: validated.description ?? null,
            isbn10: validated.isbn10 ?? null,
            isbn13: validated.isbn13 ?? null,
            edition: validated.edition ?? null,
            language: validated.language ?? null,
            publishedDate: metadata.publishedDate,
            publishedYear: validated.publishedYear ?? null,
            pageCount: metadata.pageCount,
            source,
            externalId: input.externalId,
            authors: { create: authorNames.map((name, position) => {
              const author = authorsByName.get(normalizeAuthorName(name));
              if (!author) throw new Error('Author creation failed.');
              return { position, author: { connect: { id: author.id } } };
            }) },
          },
          include: { authors: { include: { author: true }, orderBy: { position: 'asc' } } },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return { book, created: true };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const identityMatch = await database.book.findUnique({
          where: { source_externalId: { source, externalId: input.externalId } },
          include: { authors: { include: { author: true }, orderBy: { position: 'asc' } } },
        });
        if (identityMatch) return { book: identityMatch, created: false };
        throw new AppError(409, 'DUPLICATE_BOOK', 'A book with this ISBN or identity already exists.');
      }
      throw error;
    }
  };
}

export const importProviderBook = createImportBookService();
