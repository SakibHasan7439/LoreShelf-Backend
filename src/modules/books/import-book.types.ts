import { z } from 'zod';

export const importBookSchema = z.object({
  source: z.enum(['google-books', 'open-library']),
  externalId: z.string().trim().min(1).max(255),
}).strict();

export type ImportBookInput = z.infer<typeof importBookSchema>;
