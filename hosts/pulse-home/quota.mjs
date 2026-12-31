import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const PULSE_BYTES = 10 * 1024 * 1024;
export const DAY = 24 * 60 * 60;
export const OWNER_CLOCK_TOLERANCE_SECONDS = 30;

export function httpError(status, message, retryAfter) {
  // Fastify and the TUS storage adapter use different names for the HTTP status.
  return Object.assign(new Error(message), {
    statusCode: status, status_code: status, body: message + "\n", retryAfter,
  });
}

export class PublishQuota {
  constructor(file, { storageBytes, minFreeBytes }) {
    this.db = new DatabaseSync(file);
    this.storageBytes = storageBytes;
    this.minFreeBytes = minFreeBytes;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, issued INTEGER NOT NULL,
        expires INTEGER NOT NULL, client TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS reservation_time ON reservations (issued);
      CREATE INDEX IF NOT EXISTS reservation_client ON reservations (client, issued);
      CREATE TABLE IF NOT EXISTS starts (anchor TEXT PRIMARY KEY, client TEXT NOT NULL, started INTEGER NOT NULL,
        confirmed INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS client_starts ON starts (client, started);
      CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, anchor TEXT NOT NULL, kind TEXT NOT NULL,
        bytes INTEGER NOT NULL, state TEXT NOT NULL, removed INTEGER);
      -- Older hosts allowed multiple files of the same kind. Keep every one in
      -- the budget. New creates enforce uniqueness inside admit's write lock.
      CREATE INDEX IF NOT EXISTS active_family ON artifacts(anchor, kind) WHERE state != 'removed';
      DROP INDEX IF EXISTS active_kind;
      -- Only the unwritten portion needs free space. Rebuild offsets from TUS at startup.
      CREATE TEMP TABLE upload_offsets (id TEXT PRIMARY KEY, received INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS video_replies (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, child TEXT NOT NULL UNIQUE,
        parent TEXT NOT NULL, at_ms INTEGER NOT NULL, expires INTEGER);
      CREATE INDEX IF NOT EXISTS thread ON video_replies(parent, sequence);
      CREATE TABLE IF NOT EXISTS previews (
        key TEXT PRIMARY KEY, video TEXT NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL,
        UNIQUE(video, generation, expires));
      CREATE INDEX IF NOT EXISTS preview_expiry ON previews(expires);
    `);
  }

  transaction(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  issue({ id, client, now, expires, replyTo }) {
    this.transaction(() => {
      const recent = this.db.prepare("SELECT COUNT(*) AS total FROM reservations WHERE issued > ?");
      const mine = this.db.prepare("SELECT COUNT(*) AS total FROM reservations WHERE client = ? AND issued > ?");
      if (mine.get(client, now - 3600).total >= 30 || recent.get(now - 3600).total >= 1500) {
        throw httpError(429, "Too many link requests. Try again later.", 3600);
      }
      this.db.prepare("INSERT INTO reservations(id, issued, expires, client) VALUES(?,?,?,?)")
        .run(id, now, expires, client);
      if (replyTo) this.db.prepare("INSERT INTO video_replies(child, parent, at_ms) VALUES(?,?,?)")
        .run(id, replyTo.artifactId, replyTo.atMs);
    });
  }

  // A reservation alone never publishes anything. The owner requests the first
  // shareable link once the upload has finished. Retrying it keeps the original expiry.
  publishReply(id, expires) {
    this.db.prepare("UPDATE video_replies SET expires=? WHERE child=? AND expires IS NULL")
      .run(expires, id);
  }

  replies(parent, before, now) {
    return this.db.prepare(`SELECT r.sequence, r.child AS artifactId, r.at_ms AS atMs, r.expires
      FROM video_replies r JOIN artifacts a ON a.id=r.child
      WHERE r.parent=? AND r.sequence<? AND r.expires>? AND a.state='ready' AND a.kind='video'
      ORDER BY r.sequence DESC LIMIT 51`).all(parent, before, now);
  }

  // Keep preview access separate from playback. A later view link must never extend an older
  // preview's lifetime, even if both links point to the same upload.
  issuePreview(video, generation, expires) {
    this.db.prepare("INSERT OR IGNORE INTO previews(key, video, generation, expires) VALUES(?,?,?,?)")
      .run(randomUUID(), video, generation, expires);
    return this.db.prepare("SELECT key FROM previews WHERE video=? AND generation=? AND expires=?")
      .get(video, generation, expires).key;
  }

  preview(key, now) {
    return this.db.prepare("SELECT video, generation, expires FROM previews WHERE key=? AND expires>?")
      .get(key, now);
  }

  reserved(id) {
    return Boolean(this.db.prepare("SELECT 1 FROM reservations WHERE id = ?").get(id));
  }

  // This transaction admits the declared bytes before the local adapter creates a file.
  // Pending starts count while other requests compete for the last slot.
  admit({ id, anchor, kind, bytes, client, now, freeBytes }) {
    this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id);
      if (existing && (existing.state !== "removed" || existing.anchor !== anchor || existing.kind !== kind)) {
        throw httpError(409, "This artifact ID is already in use.");
      }
      if (id !== anchor && this.reserved(id)) throw httpError(409, "This artifact ID is reserved.");
      const slots = this.db.prepare("SELECT kind, bytes FROM artifacts WHERE anchor = ? AND state != 'removed'").all(anchor);
      if (slots.some(slot => slot.kind === kind)) throw httpError(409, "This Pulse already has an artifact of that kind.");
      if (bytes + slots.reduce((sum, slot) => sum + slot.bytes, 0) > PULSE_BYTES) {
        throw httpError(413, "A Pulse and its related files may total at most 10 MiB.");
      }
      const usage = this.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes,
        COALESCE(SUM(CASE WHEN state IN ('admitting','uploading') THEN bytes - COALESCE(received, 0) ELSE 0 END), 0) AS outstanding
        FROM artifacts LEFT JOIN upload_offsets USING(id)`).get();
      if ((!existing && usage.count >= 50000) || usage.bytes + bytes > this.storageBytes ||
          freeBytes - usage.outstanding - bytes < this.minFreeBytes) {
        throw httpError(507, "The Vault has no capacity for another upload.");
      }
      if (!this.db.prepare("SELECT 1 FROM starts WHERE anchor = ?").get(anchor)) {
        const previous = this.db.prepare("SELECT started FROM starts WHERE client = ? AND started > ? ORDER BY started")
          .all(client, now - DAY);
        if (previous.length >= 2) {
          throw httpError(429, "Two Pulses have already started from this address in the last 24 hours.",
            Math.max(1, previous[0].started + DAY - now));
        }
        this.db.prepare("INSERT INTO starts(anchor, client, started) VALUES(?,?,?)").run(anchor, client, now);
      }
      this.db.prepare(`INSERT INTO artifacts(id, anchor, kind, bytes, state) VALUES(?,?,?,?,'admitting')
        ON CONFLICT(id) DO UPDATE SET state='admitting', bytes=excluded.bytes, removed=NULL`)
        .run(id, anchor, kind, bytes);
    });
  }

  confirm(id) {
    this.transaction(() => {
      this.db.prepare("UPDATE starts SET confirmed=1 WHERE anchor = (SELECT anchor FROM artifacts WHERE id=?)").run(id);
      this.db.prepare("UPDATE artifacts SET state='uploading' WHERE id=? AND state='admitting'").run(id);
    });
  }

  progress(id, offset) {
    this.db.prepare(`INSERT OR REPLACE INTO upload_offsets(id, received)
      SELECT id, MIN(bytes, ?) FROM artifacts WHERE id=? AND state='uploading'`).run(offset, id);
  }

  // Refund unsuccessful creates only. Canceling a successfully created TUS upload keeps its start.
  release(id, now) {
    this.transaction(() => this.#release(id, now));
  }

  #release(id, now) {
    this.db.prepare("DELETE FROM upload_offsets WHERE id=?").run(id);
    // Idle, unfinished TUS creates may be reclaimed under the same reservation.
    this.db.prepare("DELETE FROM video_replies WHERE parent=? OR (child=? AND expires IS NOT NULL)").run(id, id);
    this.db.prepare("DELETE FROM previews WHERE video=?").run(id);
    const row = this.db.prepare("SELECT anchor FROM artifacts WHERE id=?").get(id);
    if (!row) return;
    this.db.prepare("UPDATE artifacts SET bytes=0, state='removed', removed=? WHERE id=?").run(now, id);
    this.db.prepare(`DELETE FROM starts WHERE anchor=? AND confirmed=0
      AND NOT EXISTS (SELECT 1 FROM artifacts WHERE anchor=? AND state!='removed')`).run(row.anchor, row.anchor);
  }

  ready(id) {
    this.db.prepare("UPDATE artifacts SET state='ready' WHERE id=? AND state!='removed'").run(id);
    this.db.prepare("DELETE FROM upload_offsets WHERE id=?").run(id);
  }

  // Reconcile both directions in one transaction before listening. Old families
  // with no recorded IP keep their start without charging today's caller.
  reconcile(inventory, now) {
    this.transaction(() => {
      const active = this.db.prepare("SELECT id FROM artifacts WHERE state!='removed'").all();
      for (const { id } of active) {
        if (!inventory.has(id)) this.#release(id, now);
      }
      const start = this.db.prepare(`INSERT INTO starts(anchor, client, started, confirmed) VALUES(?, 'legacy', 0, 1)
        ON CONFLICT(anchor) DO UPDATE SET confirmed=1 WHERE confirmed=0`);
      const restore = this.db.prepare(`INSERT INTO artifacts(id, anchor, kind, bytes, state) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes, state=excluded.state, removed=NULL
        WHERE anchor=excluded.anchor AND kind=excluded.kind`);
      for (const [id, { anchor, kind, bytes, ready, received }] of inventory) {
        start.run(anchor);
        const result = restore.run(id, anchor, kind, bytes, ready ? "ready" : "uploading");
        if (!result.changes) throw new Error("Stored artifact conflicts with its original quota binding.");
        if (!ready) this.progress(id, received);
      }
    });
  }

  prune(now, keepTombstonesSeconds) {
    this.transaction(() => {
      const cutoff = now - OWNER_CLOCK_TOLERANCE_SECONDS;
      // Older starts no longer count against an IP, but still identify related uploads.
      this.db.prepare(`DELETE FROM starts WHERE started <= ?
        AND NOT EXISTS (SELECT 1 FROM artifacts WHERE anchor=starts.anchor AND state!='removed')
        AND NOT EXISTS (SELECT 1 FROM reservations WHERE id=starts.anchor AND expires>=?)`).run(now - DAY, cutoff);
      this.db.prepare("DELETE FROM reservations WHERE expires < ? AND issued <= ?").run(cutoff, now - 3600);
      this.db.prepare(`DELETE FROM video_replies WHERE expires <= ? OR
        (expires IS NULL AND NOT EXISTS (SELECT 1 FROM reservations WHERE id=child))`).run(now);
      this.db.prepare("DELETE FROM previews WHERE expires <= ?").run(now);
      this.db.prepare("DELETE FROM artifacts WHERE state='removed' AND removed < ?").run(now - keepTombstonesSeconds);
    });
  }

  close() { this.db.close(); }
}
