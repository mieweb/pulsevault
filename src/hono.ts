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
    let handled = true;
    await core.handler(incoming, head ?? outgoing, () => {
      handled = false;
    });
    if (!handled) return next();
    // Downstream response middleware may add headers. Keep the exported
    // marker shared by the Node adapter unchanged between requests.
    if (!head) return RESPONSE_ALREADY_SENT.clone();

    const headers = new Headers();
    for (const [name, value] of Object.entries(head.getHeaders())) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else {
        headers.set(name, String(value));
      }
    }
    return new Response(null, { status: head.statusCode, headers });
  };
}

export default mxVaultHono;
