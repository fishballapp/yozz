import { sql } from './sql.ts';

/**
 * A SQL guard that the caller's session row is still there, for a write to carry: a password change
 * or a sign-out elsewhere deletes it while the request is in flight.
 */
export const sessionExists = ({ sessionId, userId }: Record<'sessionId' | 'userId', string>) =>
  sql`EXISTS (SELECT 1 FROM session WHERE id = ${sessionId} AND userId = ${userId})`;
