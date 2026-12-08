import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PulseVaultRequest } from './request.js';
import type { PulseVaultAuthorize, PulseVaultAuthorizeContext } from './authorize.js';

/**
 * Claims signed into a capability token. `kid` lets a secret be rotated with
 * an overlap window (old + new key both verify) instead of instantly
 * invalidating every outstanding token; `iat` closes a clock-skew gap where
 * signing only `exp` would let a slow server clock accept an already-expired
 * token; `issuer` binds the token to the issuing deployment's identity so a
 * secret accidentally shared between two independent orgs can't be replayed
 * across them.
 */
export type CapabilityTokenClaims = {
  /** The artifact (or session-anchor artifact — see `relatedTo`) this token authorizes. */
  artifactId: string;
  /** Issued-at, seconds since epoch. */
  iat: number;
  /** Expiry, seconds since epoch. */
  exp: number;
  /** Key id, looked up via `lookupSecret` at verify time. */
  kid: string;
  /** Issuing deployment's identity, e.g. `"https://vault.acme-hospital.org"`. */
  issuer: string;
  /**
   * A view token only opens artifacts. A paired upload requires server-side owner attribution.
   */
  use?: 'view' | 'paired-upload';
  /**
   * The host's key for the place this upload goes to (`issueCapabilityToken`'s `ref`), 1–200
   * characters. A client reads it from the token of a pairing link (PROTOCOL.md §3.1, §5.6), so
   * it is signed and nowhere else in the link. The server never acts on it.
   */
  ref?: string;
  /**
   * Opaque host data (`issueCapabilityToken`'s `context`): who the upload is for, where it goes.
   * Signed with the rest, so it can't be changed by whoever holds the token; stored with the
   * artifact at create and handed back to every hook. JSON, at most `MAX_CONTEXT_BYTES` encoded.
   */
  ctx?: unknown;
};

const DEFAULT_EXPIRY_SECONDS = 1800; // 30 minutes — long enough for one upload session.
const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;
/**
 * Cap on the encoded `context` claim. The token travels in a QR code and in every request's
 * `Authorization` header, so a context is an owner and a destination, not a record.
 */
export const MAX_CONTEXT_BYTES = 1024;
/**
 * Cap on the `ref` claim, in characters (Unicode code points, as everywhere in the protocol): it
 * rides in the token of every link, and is a key, not a record.
 */
const MAX_REF_LENGTH = 200;

/**
 * A usable `ref` claim: a string of 1 to `MAX_REF_LENGTH` characters, well-formed (no unpaired
 * surrogate), so every client decodes the same key from it.
 */
const isRef = (value: unknown): value is string =>
  typeof value === 'string' &&
  value !== '' &&
  value.isWellFormed() &&
  // A code point is one or two UTF-16 units, so only a string between the two needs counting.
  (value.length <= MAX_REF_LENGTH ||
    (value.length <= 2 * MAX_REF_LENGTH && Array.from(value).length <= MAX_REF_LENGTH));

/** `JSON.stringify` a context, refusing anything that isn't plain JSON or is too large. */
function encodeContext(context: unknown): string {
  if (context === undefined) {
    throw new TypeError('`context` must be JSON (an object, array, string, number, boolean or null)');
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(context);
  } catch {
    throw new TypeError('`context` must be JSON-serializable');
  }
  if (encoded === undefined) {
    throw new TypeError('`context` must be JSON (an object, array, string, number, boolean or null)');
  }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_CONTEXT_BYTES) {
    throw new TypeError(`\`context\` must encode to at most ${MAX_CONTEXT_BYTES} bytes of JSON`);
  }
  return encoded;
}

function base64urlEncode(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/**
 * The key view tokens are signed with: derived from the deployment's secret, so it needs no new
 * configuration, but distinct from it — a verifier that predates view tokens checks the
 * signature against the secret itself and rejects a view token instead of treating it as an
 * upload capability.
 */
function viewKey(secret: string): string {
  return createHmac('sha256', secret).update('pulsevault view token v1').digest('base64url');
}

/** Constant-time string comparison, tolerant of mismatched lengths (returns `false` rather than throwing). */
function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export type IssueCapabilityTokenOptions = {
  /** Key id this token is signed under. Required so rotation has an explicit overlap window. */
  keyId: string;
  /** Issuing deployment's identity. Required so cross-issuer replay can be rejected at verify time. */
  issuer: string;
  /** Token lifetime in seconds. Defaults to 1800 (30 minutes). */
  expirySeconds?: number;
  /**
   * Opaque host data signed into the token (`ctx` claim): the owner, the destination — whatever
   * the host would otherwise keep in a table keyed by artifactId. PulseVault stores it with the
   * artifact at create and hands it to `authorize`, `onUploadComplete`, `getStatus` and
   * `getPulse`, so most hosts need no lookup table of their own. JSON, at most 1 KiB encoded.
   */
  context?: unknown;
  /**
   * The host's key for the place this upload goes to (`ref` claim), e.g. `"u1:ticket:42"` —
   * one per owner and place, 1–200 characters, compared exactly (no case folding). Pulse reads
   * it from the token of a pairing link and opens the recorder on that place's draft; of two
   * links for a place it keeps the one that expires later. The key travels nowhere else, and a
   * server that verifies its tokens refuses one whose `ref` was changed, so nobody can point
   * someone's place at another upload. Readable by whoever holds the token, so not a secret;
   * PulseVault never acts on it and hands it to no hook, so what the host's own hooks need goes
   * in `context`.
   */
  ref?: string;
};

/**
 * Mint a stateless, HMAC-signed capability token scoped to one artifact (or
 * session-anchor artifact). No server-side session table — verification is a
 * pure function of `(token, secret)`, so the issuing deployment can rotate
 * keys, change its TTL policy, or revoke at the artifact level entirely on
 * its own schedule. See `createCapabilityAuthorize` to use this as the
 * plugin's `authorize` hook directly.
 */
export function issueCapabilityToken(
  artifactId: string,
  secret: string,
  opts: IssueCapabilityTokenOptions,
): string {
  return issueTimedCapabilityToken(artifactId, secret, opts).token;
}

/** The same signed token and its exact expiry for a reservation response. */
export function issueTimedCapabilityToken(
  artifactId: string,
  secret: string,
  opts: IssueCapabilityTokenOptions & { use?: 'paired-upload' },
): { token: string; expiresAt: number } {
  if (opts.ref !== undefined && !isRef(opts.ref)) {
    throw new TypeError(
      `issueCapabilityToken: \`ref\` must be a non-empty, well-formed string of at most ${MAX_REF_LENGTH} characters`,
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const claims: CapabilityTokenClaims = {
    artifactId,
    iat: now,
    exp: now + (opts.expirySeconds ?? DEFAULT_EXPIRY_SECONDS),
    kid: opts.keyId,
    issuer: opts.issuer,
    ...(opts.use === 'paired-upload' && { use: opts.use }),
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
    // Round-tripped through JSON so the claim is exactly what a verifier will read back.
    ...(opts.context !== undefined ? { ctx: JSON.parse(encodeContext(opts.context)) } : {}),
  };
  const payload = base64urlEncode(JSON.stringify(claims));
  return { token: `${payload}.${sign(payload, secret)}`, expiresAt: claims.exp };
}

export type IssueViewTokenOptions = {
  /** Key id this token is signed under (its view key is derived from that key's secret). */
  keyId: string;
  /** Issuing deployment's identity. */
  issuer: string;
  /** Token lifetime in seconds — the host's choice for this link; there is no default. */
  expirySeconds: number;
};

/**
 * Mint a read-only view token for one artifact: it opens that artifact and the artifacts
 * `relatedTo` it (`GET {prefix}/artifacts/<id>?token=`), and nothing else — no uploads, no
 * deletes, no further view links. Signed with a key derived from `secret`, so only a verifier
 * that knows view tokens (`verifyViewToken`, `createCapabilityAuthorize`) accepts it.
 */
export function issueViewToken(
  artifactId: string,
  secret: string,
  opts: IssueViewTokenOptions,
): string {
  // At least a second: `exp` is whole seconds, so anything less is a link already expired.
  if (!Number.isFinite(opts.expirySeconds) || opts.expirySeconds < 1) {
    throw new TypeError('issueViewToken: `expirySeconds` must be a number of seconds, at least 1');
  }
  const now = Math.floor(Date.now() / 1000);
  const claims: CapabilityTokenClaims = {
    artifactId,
    iat: now,
    exp: now + Math.floor(opts.expirySeconds),
    kid: opts.keyId,
    issuer: opts.issuer,
    use: 'view',
  };
  const payload = base64urlEncode(JSON.stringify(claims));
  return `${payload}.${sign(payload, viewKey(secret))}`;
}

/** Look up the signing secret for a given key id. Return `null`/`undefined` for an unrecognized `kid`. */
export type LookupSecret = (keyId: string) => string | null | undefined;

export type VerifyCapabilityTokenOptions = {
  /** Must match the token's `issuer` claim exactly. */
  issuer: string;
  /** Clock-skew tolerance in seconds applied to both `iat` and `exp` checks. Defaults to 30. */
  clockToleranceSeconds?: number;
  /**
   * Whether `createCapabilityAuthorize` holds a create to the shape of a pulse: a video only
   * under the token's own `artifactId` (with no `relatedTo`), and a thumbnail, beat manifest or
   * captions only under another id, `relatedTo` the token's. Defaults to `true`, matching the
   * core's `pulseShape` option; set `false` there and here for non-Pulse uploads.
   */
  pulseShape?: boolean;
};

/** Decode and check a token's claims and signature; `null` for any failure. */
function verifyToken(
  token: string,
  lookupSecret: LookupSecret,
  opts: VerifyCapabilityTokenOptions,
  use: 'upload' | 'view',
): { artifactId: string; exp: number; ref?: string; context?: unknown; paired?: true } | null {
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!payload || !signature) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  // Valid JSON that isn't an object (e.g. the literal `null`, a number, a
  // string) must fail like every other malformed token — return null rather
  // than throw on the property access below.
  if (typeof parsed !== 'object' || parsed === null) return null;
  const claims = parsed as Partial<CapabilityTokenClaims>;
  if (
    typeof claims.artifactId !== 'string' ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number' ||
    typeof claims.kid !== 'string' ||
    typeof claims.issuer !== 'string'
  ) {
    return null;
  }
  // A view token is never an upload capability, and vice versa.
  if (use === 'view' ? claims.use !== 'view' : claims.use !== undefined && claims.use !== 'paired-upload') return null;

  const secret = lookupSecret(claims.kid);
  if (!secret) return null;
  const key = use === 'view' ? viewKey(secret) : secret;
  if (!timingSafeEqualStrings(signature, sign(payload, key))) return null;

  const tolerance = opts.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iat > now + tolerance) return null;
  if (claims.exp < now - tolerance) return null;
  if (claims.issuer !== opts.issuer) return null;
  // The signature already covers `ctx`; the size cap is enforced on the way in, and checked
  // again here so a token minted elsewhere with the same secret can't carry a huge context.
  if (claims.ctx !== undefined) {
    try {
      encodeContext(claims.ctx);
    } catch {
      return null;
    }
  }

  return {
    artifactId: claims.artifactId,
    exp: claims.exp,
    ...(claims.use === 'paired-upload' && { paired: true as const }),
    // The server never acts on `ref`, so one that isn't a usable key (a token minted elsewhere
    // with the same secret) is left out, not a reason to refuse the token.
    ...(isRef(claims.ref) ? { ref: claims.ref } : {}),
    ...(claims.ctx !== undefined ? { context: claims.ctx } : {}),
  };
}

/**
 * Verify a token minted by `issueCapabilityToken`. Returns the authorized
 * `artifactId` (with the token's `ref` and `context`, when it has them) on
 * success, or `null` for any failure (malformed token, unknown `kid`, bad
 * signature, expired, issued too far in the future, issuer mismatch, or a view
 * token) — deliberately collapsed to one failure shape so callers can't
 * accidentally branch on *why* a token failed and leak which part was wrong to
 * an attacker. A `ref` claim that isn't a string of 1–200 characters is left
 * out of the result; it never fails the token.
 */
export function verifyCapabilityToken(
  token: string,
  lookupSecret: LookupSecret,
  opts: VerifyCapabilityTokenOptions,
): { artifactId: string; ref?: string; context?: unknown; paired?: true } | null {
  const verified = verifyToken(token, lookupSecret, opts, 'upload');
  if (!verified) return null;
  return {
    artifactId: verified.artifactId,
    ...(verified.paired && { paired: true as const }),
    ...(verified.ref !== undefined ? { ref: verified.ref } : {}),
    ...(verified.context !== undefined ? { context: verified.context } : {}),
  };
}

/**
 * Verify a view token minted by `issueViewToken`. Returns the `artifactId` it opens and its
 * `exp`, or `null` for any failure — including an upload capability token, which is not a view
 * token.
 */
export function verifyViewToken(
  token: string,
  lookupSecret: LookupSecret,
  opts: VerifyCapabilityTokenOptions,
): { artifactId: string; exp: number } | null {
  const verified = verifyToken(token, lookupSecret, opts, 'view');
  return verified && { artifactId: verified.artifactId, exp: verified.exp };
}

/** Pull a bearer token from the `Authorization` header, falling back to `ctx.token` (the `resolve`-phase query-string forward). */
function extractToken(
  request: PulseVaultRequest,
  ctx: Pick<PulseVaultAuthorizeContext, 'token'>,
): string | undefined {
  const header = request.headers.authorization;
  // Match the auth scheme case-insensitively per RFC 7235 (clients may send
  // `bearer `/`BEARER `); the prefix is fixed-length so the slice is unchanged.
  if (typeof header === 'string' && /^Bearer /i.test(header)) {
    return header.slice('Bearer '.length);
  }
  return ctx.token;
}

/**
 * Ready-made `authorize` hook backed by `verifyCapabilityToken`. Pass this
 * directly as the plugin's `authorize` option for a secure-by-default setup
 * with no custom auth code:
 *
 * ```ts
 * await app.register(pulseVault, {
 *   // ...
 *   authorize: createCapabilityAuthorize((kid) => keys[kid] ?? null, {
 *     issuer: "https://vault.acme-hospital.org",
 *   }),
 * });
 * ```
 *
 * Authorizes the request if the token's `artifactId` matches either the
 * artifact being acted on, or that artifact's `relatedTo` session anchor —
 * so one token issued for a pulse's video also covers its captions, beat
 * manifest and thumbnail uploaded in the same session, without minting a
 * token per artifact.
 *
 * A view token (`issueViewToken`) is accepted only to open an artifact (the
 * `"resolve"` phase). Every other phase — uploading, deleting, and minting a
 * view link (`"share"`) — needs the capability token itself, so a shared link
 * can't be used to change anything or to extend itself.
 */
export function createCapabilityAuthorize(
  lookupSecret: LookupSecret,
  opts: VerifyCapabilityTokenOptions,
): PulseVaultAuthorize {
  const pulseShape = opts.pulseShape ?? true;
  return async (request, ctx) => {
    const token = extractToken(request, ctx);
    if (!token) {
      throw Object.assign(new Error('Missing capability token'), { statusCode: 401 });
    }
    const readOnly = ctx.phase === 'resolve' || ctx.phase === 'status';
    const capability = verifyCapabilityToken(token, lookupSecret, opts);
    const verified =
      capability ?? (readOnly ? verifyViewToken(token, lookupSecret, opts) : null);
    if (!verified) {
      throw Object.assign(new Error('Invalid or expired capability token'), { statusCode: 403 });
    }
    if (capability?.paired && ctx.phase === 'create' &&
        (!ctx.context || typeof ctx.context !== 'object' || !('ownerId' in ctx.context) ||
         typeof ctx.context.ownerId !== 'string' || !ctx.context.ownerId)) {
      throw Object.assign(new Error('Paired upload owner unavailable'), { statusCode: 403 });
    }
    if (pulseShape && ctx.phase === 'create') {
      // The shape of a pulse: the token names the video, and only the video is created under
      // that id. Everything else is created under its own id, `relatedTo` the token's. Without
      // this, a token could create any number of videos under ids of the client's choosing, or
      // take the video's own id with a thumbnail so the real video can never land.
      const ok =
        ctx.kind === 'video'
          ? ctx.artifactId === verified.artifactId && ctx.relatedTo === undefined
          : ctx.relatedTo === verified.artifactId && ctx.artifactId !== verified.artifactId;
      if (!ok) {
        throw Object.assign(
          new Error(
            ctx.kind === 'video'
              ? 'A video is uploaded under the token’s own artifactId, with no relatedTo'
              : `A ${ctx.kind} is uploaded under its own artifactId, relatedTo the token’s`,
          ),
          { statusCode: 403 },
        );
      }
    } else if (ctx.artifactId !== verified.artifactId && ctx.relatedTo !== verified.artifactId) {
      throw Object.assign(new Error('Token does not authorize this artifact'), { statusCode: 403 });
    }
    // The token's context is stored with the artifact it creates, so every later hook, status
    // read and replay gets it without a host lookup.
    if (ctx.phase === 'create' && capability?.context !== undefined) {
      return { context: capability.context };
    }
    return undefined;
  };
}
