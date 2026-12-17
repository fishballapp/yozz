import type { z } from 'zod';

/** Total: text that is not JSON, or not a value `schema` takes, reads as null. */
export const jsonParser =
  <T>(schema: z.ZodType<T>) =>
  (json: string): T | null => {
    try {
      const parsed = schema.safeParse(JSON.parse(json) as unknown);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };
