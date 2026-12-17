import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { lookupMailServers } from '../autoconfig/lookup.ts';
import { endpoint, rejectRequest } from '../http.ts';
import { requireSession } from '../http-auth.ts';
import { requireRateLimit } from '../rate-limit.ts';
import { parseHostname } from '../relay/target.ts';

export const AutoconfigRoutes = HttpRouter.addAll([
  /** Touches nothing of the account's, so the request need not name one: any session will do. */
  endpoint('GET', '/api/v1/autoconfig', async context => {
    const { user } = await requireSession(context);
    const { searchParams } = new URL(context.request.originalUrl);
    const domain = parseHostname(searchParams.get('domain') ?? '');
    if (!domain) rejectRequest(400, 'Invalid domain');
    // Shares the relay's budget: a lookup precedes a relay connection.
    await requireRateLimit(context.env.RELAY_RATE_LIMIT, user.id);
    const mailServers = await lookupMailServers(domain);
    if (!mailServers) rejectRequest(404, 'No mail configuration is published for that domain');
    return HttpServerResponse.jsonUnsafe(mailServers, {
      headers: { 'Cache-Control': 'private, max-age=86400' },
    });
  }),
]);
