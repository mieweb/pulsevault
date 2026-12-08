import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { issueTimedCapabilityToken } from './capability-token.js';
import { PULSE_OPEN_URL } from './deeplinks.js';

type Grant = { server: string; token: string; expiresAt: number };
type Reservation = Grant & { artifactId: string };

/** Host implementations may supply the same atomic operations against their own database. */
export interface UploadPairings {
  redeem(code: string): Grant | null | Promise<Grant | null>;
  reserve(grant: string): Reservation | null | Promise<Reservation | null>;
  ownerOf(artifactId: string): string | null | Promise<string | null>;
}

/** The public URL is operator configuration, never the inbound Host or forwarding headers. */
function checkedServer(value: string): string {
  const url = new URL(value);
  const local = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(value);
  if (
    !/^https?:\/\/[^/]/i.test(value) ||
    (url.protocol !== 'https:' && !local) ||
    /[?#\\]/.test(value) ||
    url.username ||
    url.password
  ) {
    throw new TypeError('Upload pairings require an HTTPS server base or loopback development URL');
  }
  return url.href.replace(/\/$/, '');
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const newSecret = () => randomBytes(32).toString('base64url');

/**
 * A host-owned SQLite database shared by every process serving this Vault. Pairing codes
 * and reusable grants are stored only as digests. An upload token contains no account data.
 * The host passes its usual upload-token signer settings and configures the same verifier.
 */
export function createSqliteUploadPairings(options: {
  database: DatabaseSync;
  server: string;
  secret: string;
  keyId: string;
  issuer: string;
  uploadTtlSeconds?: number;
}) {
  const { database, keyId, secret, issuer } = options;
  const server = checkedServer(options.server);
  const uploadTtlSeconds = options.uploadTtlSeconds ?? 1800;
  if (
    !secret ||
    !issuer ||
    !keyId ||
    !Number.isSafeInteger(uploadTtlSeconds) ||
    !Number.isFinite(new Date(Date.now() + uploadTtlSeconds * 1000).getTime()) ||
    uploadTtlSeconds < 1
  ) {
    throw new TypeError(
      'Upload pairings require signing credentials and a positive upload token lifetime',
    );
  }
  database.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS pulse_upload_pairings (
      id TEXT PRIMARY KEY, server TEXT NOT NULL, owner_id TEXT NOT NULL,
      code_hash BLOB UNIQUE, code_expires INTEGER NOT NULL,
      grant_hash BLOB UNIQUE, grant_expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pulse_paired_reservations (
      artifact_id TEXT PRIMARY KEY, pairing_id TEXT NOT NULL REFERENCES pulse_upload_pairings(id)
    );
  `);
  const insert = database.prepare(`INSERT INTO pulse_upload_pairings
    (id, server, owner_id, code_hash, code_expires, grant_expires) VALUES (?, ?, ?, ?, ?, ?)`);
  const redeem = database.prepare(`UPDATE pulse_upload_pairings SET code_hash = NULL, grant_hash = ?
    WHERE server = ? AND code_hash = ? AND code_expires > unixepoch() AND grant_expires > unixepoch()
    RETURNING grant_expires`);
  const reserve = database.prepare(`INSERT INTO pulse_paired_reservations (artifact_id, pairing_id)
    SELECT ?, id FROM pulse_upload_pairings WHERE server = ? AND grant_hash = ? AND grant_expires > unixepoch()`);
  const revoke =
    database.prepare(`UPDATE pulse_upload_pairings SET code_hash = NULL, grant_hash = NULL
    WHERE server = ? AND id = ? AND (? IS NULL OR owner_id = ?) AND (code_hash IS NOT NULL OR grant_hash IS NOT NULL)`);
  const list = database.prepare(`SELECT id, grant_expires, code_hash IS NOT NULL AS pending
    FROM pulse_upload_pairings WHERE server = ? AND owner_id = ? AND grant_expires > unixepoch()
    AND (grant_hash IS NOT NULL OR (code_hash IS NOT NULL AND code_expires > unixepoch()))
    ORDER BY grant_expires DESC, id`);
  const owner = database.prepare(`SELECT p.owner_id FROM pulse_paired_reservations r
    JOIN pulse_upload_pairings p ON p.id = r.pairing_id WHERE r.artifact_id = ? AND p.server = ?`);

  return {
    /** Call only from the host's authenticated account flow. Retain pairingId for revocation. */
    issue(input: {
      ownerId: string;
      codeExpiresAt: number;
      grantExpiresAt: number;
      form?: 'https' | 'pulsecam';
    }) {
      const { ownerId, codeExpiresAt, grantExpiresAt } = input;
      if (
        !ownerId ||
        !Number.isSafeInteger(codeExpiresAt) ||
        !Number.isSafeInteger(grantExpiresAt) ||
        !Number.isFinite(new Date(grantExpiresAt * 1000).getTime()) ||
        codeExpiresAt <= Date.now() / 1000 ||
        grantExpiresAt < codeExpiresAt
      ) {
        throw new TypeError(
          'Provide an owner and future code and grant expiry times in Unix seconds',
        );
      }
      const pairingId = randomUUID();
      const code = newSecret();
      const query = new URLSearchParams({ v: '1', server, pairingCode: code });
      const link = input.form === 'https' ? `${PULSE_OPEN_URL}#${query}` : `pulsecam://?${query}`;
      insert.run(pairingId, server, ownerId, digest(code), codeExpiresAt, grantExpiresAt);
      return { link, pairingId };
    },
    list(ownerId: string) {
      return list.all(server, ownerId).map((row) => ({
        pairingId: String(row.id),
        expiresAt: Number(row.grant_expires),
        pending: Boolean(row.pending),
      }));
    },
    /** Supply the signed-in owner ID in a self-service account action. */
    revoke(pairingId: string, ownerId?: string): boolean {
      return revoke.run(server, pairingId, ownerId ?? null, ownerId ?? null).changes !== 0;
    },
    redeem(code: string): Grant | null {
      const token = newSecret();
      const row = redeem.get(digest(token), server, digest(code));
      return row ? { server, token, expiresAt: Number(row.grant_expires) } : null;
    },
    reserve(grant: string): Reservation | null {
      const artifactId = randomUUID();
      if (!reserve.run(artifactId, server, digest(grant)).changes) return null;
      const credential = issueTimedCapabilityToken(artifactId, secret, {
        keyId,
        issuer,
        expirySeconds: uploadTtlSeconds,
        use: 'paired-upload',
      });
      return { server, artifactId, ...credential };
    },
    ownerOf(artifactId: string): string | null {
      const row = owner.get(artifactId, server);
      return row ? String(row.owner_id) : null;
    },
  };
}
