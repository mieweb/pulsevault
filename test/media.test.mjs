import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { createLocalStorage, createS3Storage } from '../dist/core.js';
import { createMXVaultMedia } from '../dist/media.js';
import { startMockS3 } from './mock-s3.mjs';

const bytes = Buffer.alloc(256 * 1024 + 3, 0xaf);
async function* input() {
  yield bytes.subarray(0, 123);
  yield bytes.subarray(123);
}

async function roundTrip(storage, reopen) {
  const media = createMXVaultMedia(storage);
  for (const size of [bytes.length, undefined]) {
    const id = await media.put(input(), size);
    const reader = createMXVaultMedia(await reopen());
    assert.deepEqual(await buffer(await reader.get(id)), bytes);
    assert.equal(await storage.resolve(id), null);
    await reader.remove(id);
    assert.equal(await media.get(id), null);
  }
  const empty = await media.put((async function* () {})(), 0);
  assert.equal((await buffer(await media.get(empty))).length, 0);
  await media.remove(empty);
  await assert.rejects(media.get('../video'), TypeError);
  await assert.rejects(media.remove('../video'), TypeError);
}

test('private local media survives restart and never becomes a Pulse artifact', async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'mxvault-test-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const open = async () => {
    const storage = createLocalStorage({ workspaceDir });
    await storage.initialize();
    return storage;
  };
  const storage = await open();
  await roundTrip(storage, open);
  const media = createMXVaultMedia(storage);
  await assert.rejects(media.put(input(), bytes.length + 1), /Incomplete/);
  async function* interrupted() {
    yield bytes;
    throw new Error('interrupted');
  }
  await assert.rejects(media.put(interrupted(), bytes.length + 1));
  await assert.rejects(media.put(interrupted()));
  assert.deepEqual((await readdir(workspaceDir)).filter(name => name.startsWith('mxmedia-')), []);
});

test('S3 media reads back through the server without exposing a signed URL', async t => {
  const bucket = 'mxvault-media';
  const mock = await startMockS3({ buckets: [bucket] });
  t.after(() => mock.close());
  const open = async () => {
    const storage = await createS3Storage({
      bucket, endpoint: mock.endpoint, region: 'us-east-1', forcePathStyle: true,
      accessKeyId: 'MOCKS3', secretAccessKey: 'MOCKS3',
      clientConfig: { requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' },
    });
    t.after(() => storage.shutdown?.());
    return storage;
  };
  await roundTrip(await open(), open);
});

test('cleanup covers metadata creation failures and preserves the original error', async () => {
  let reserved;
  let removed;
  const media = createMXVaultMedia({
    datastore: {
      read() {},
      async create({ id }) {
        reserved = id;
        throw new Error('metadata write failed');
      },
      async remove(id) {
        removed = id;
        throw new Error('object absent');
      },
    },
  });
  await assert.rejects(media.put(input(), bytes.length), /metadata write failed/);
  assert.ok(reserved);
  assert.equal(removed, reserved);
});
