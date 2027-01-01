import { ServerResponse } from 'node:http';
import type { HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { MiddlewareHandler } from 'hono';
import type { PulseVaultCore } from './core.js';

/**
 * Mount before body readers on Hono's Node HTTP/1 server. Pass the original
 * streams to the same core used by Fastify and Connect. Its handler owns the
 * response for Vault endpoints and falls through for the host's other routes.
 * The host owns the core and calls shutdown() after draining the listener.
 */
export function mxVaultHono(
  core: Pick<PulseVaultCore, 'handler'>,
): MiddlewareHandler<{ Bindings: HttpBindings }> {
  return async (c, next) => {
    const { incoming, outgoing } = c.env ?? {};
    if (!incoming || !outgoing) {
      throw new TypeError('mxVaultHono requires @hono/node-server HTTP bindings');
    }
    // Hono rebuilds every HEAD response, including the already-sent marker.
    // Let it send the offset and other headers itself. There is no HEAD body.
    const head = incoming.method === 'HEAD' ? new ServerResponse(incoming) : undefined;
    // Hono middleware (e.g. CORS) prepares headers on the Web response. Seed
    // the Node response before the core calls writeHead, so Vault's own
    // values win. Undo this on fallthrough so Hono can still remove headers.
    const headers = c.res.headers;
    const target = head ?? outgoing;
    const previous = outgoing.getHeaders();
    let handled = true;
    try {
      target.setHeaders(headers);
      await core.handler(incoming, target, () => {
        handled = false;
      });
    } finally {
      if (!head && !outgoing.headersSent) {
        for (const name of headers.keys()) {
          const original = previous[name];
          if (original === undefined) outgoing.removeHeader(name);
          else outgoing.setHeader(name, original);
        }
      }
    }
    if (!handled) return next();
    if (!head) {
      // Assign a per-request marker. Hono merges prepared headers into it,
      // and its Node adapter must see the materialized, already-sent response
      // rather than treating the merged response as a new, cached empty body.
      c.res = RESPONSE_ALREADY_SENT.clone();
      void c.res.body;
      return c.res;
    }

    // Replace earlier Hono values too, since Hono merges them on return.
    for (const [name, value] of Object.entries(head.getHeaders())) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        headers.delete(name);
        for (const item of value) headers.append(name, item);
      } else {
        headers.set(name, String(value));
      }
    }
    return new Response(null, { status: head.statusCode, headers });
  };
}

export default mxVaultHono;
