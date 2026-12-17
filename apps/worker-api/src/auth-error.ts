import { APIError } from 'better-auth/api';

type AuthErrorStatus = ConstructorParameters<typeof APIError>[0];

/** Refuses a request from inside Better Auth, in the `{ code, message }` shape its client reads. */
export function rejectAuthRequest(
  status: AuthErrorStatus,
  message: string,
  code = String(status),
): never {
  throw new APIError(status, { message, code });
}
