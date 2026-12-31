import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ERRORS, Upload } from '@tus/server';
import { isUuid } from './lib/uuid.js';
import type { PulseVaultStorage } from './storage/types.js';

/** Private, immutable objects. The embedding server owns access checks and public identifiers. */
export interface MXVaultMedia {
  put(bytes: AsyncIterable<Uint8Array>, size?: number): Promise<string>;
  get(id: string): Promise<AsyncIterable<Uint8Array> | null>;
  remove(id: string): Promise<void>;
}

// A flat key cannot be a Pulse upload id (<kind>/<uuid><ext>). Client filenames,
// Matrix media IDs and URLs never become paths. Use a private workspace/bucket.
function key(id: string): string {
  if (!isUuid(id)) throw new TypeError('Invalid media object ID');
  return 'mxmedia-' + id;
}

/**
 * Adapt the same local or S3 datastore used for resumable uploads to one-shot binary
 * streams. The host initializes and closes storage, and limits the incoming stream.
 * Raw objects have no Pulse sidecars, capability URLs, video conversion or replay hooks.
 */
export function createMXVaultMedia(storage: PulseVaultStorage): MXVaultMedia {
  const { datastore } = storage;
  const remove = (name: string) => storage.removeUpload?.(name) ?? datastore.remove(name);
  // @tus/utils' base class omits read(). Both MXVault datastores implement it.
  if (!('read' in datastore) || typeof datastore.read !== 'function') {
    throw new TypeError('MXVault media requires a readable datastore');
  }
  const read = datastore.read.bind(datastore) as (id: string) => Readable | Promise<Readable>;

  async function write(bytes: AsyncIterable<Uint8Array>, size: number): Promise<string> {
    if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('Invalid media length');
    const id = randomUUID();
    const name = key(id);
    try {
      await datastore.create(new Upload({ id: name, offset: 0, size }));
      const written = await datastore.write(Readable.from(bytes, { objectMode: false }), name, 0);
      if (written !== size) throw new Error('Incomplete media object');
      return id;
    } catch (error) {
      // Creation itself can fail part way through writing the metadata.
      // Preserve the original failure when no object exists to remove.
      await remove(name).catch(() => {});
      throw error;
    }
  }

  return {
    async put(bytes, size) {
      if (size !== undefined) return write(bytes, size);
      // Multipart object stores need the final length before writing the last part.
      // Stage only chunked/unknown-length uploads in a private temporary directory.
      const dir = await mkdtemp(join(tmpdir(), 'mxvault-'));
      try {
        const path = join(dir, 'body');
        await pipeline(bytes, createWriteStream(path, { mode: 0o600 }));
        return await write(createReadStream(path), (await stat(path)).size);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async get(id) {
      const name = key(id);
      try {
        const upload = await datastore.getUpload(name);
        if (upload.size !== upload.offset) return null;
        return await read(name);
      } catch (error) {
        // The S3 store can load a different copy of @tus/utils.
        const status = (error as { status_code?: number } | null)?.status_code;
        if (status === ERRORS.FILE_NOT_FOUND.status_code || status === ERRORS.FILE_NO_LONGER_EXISTS.status_code) {
          return null;
        }
        throw error;
      }
    },
    async remove(id) {
      await remove(key(id));
    },
  };
}
