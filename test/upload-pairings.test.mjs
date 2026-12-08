import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import pulseVault, {
  createCapabilityAuthorize,
  createLocalStorage,
  createSqliteUploadPairings,
  createViewLinkIssuer,
} from '../dist/app.js';
import { tusCreate, uploadFull } from './helpers.mjs';

const signing = { secret: 'local-test-secret', issuer: 'vault', keyId: '1' };
const server = 'https://vault.example/pulsevault';
const ownerId = 'private-owner-994';
const now = () => Math.floor(Date.now() / 1000);
const input = () => ({ ownerId, codeExpiresAt: now() + 120, grantExpiresAt: now() + 500 });
const openStore = (database, url = server) =>
  createSqliteUploadPairings({ database, server: url, ...signing });
const codeOf = (link) => new URL(link).searchParams.get('pairingCode');
const auth = (token) => ({ Authorization: 'Bearer ' + token });

test('pairing redemption, expiry, revocation and attribution persist across workers and restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pv-pairings-'));
  const file = join(dir, 'pairings.sqlite');
  let db = new DatabaseSync(file);
  const worker = new DatabaseSync(file);
  try {
    const first = openStore(db);
    const second = openStore(worker);
    const foreign = openStore(db, 'https://different.example/pulsevault');
    const { link, pairingId } = first.issue(input());
    const code = codeOf(link);
    assert.match(code, /^[\w-]{43}$/);
    assert.deepEqual([...new URL(link).searchParams.keys()], ['v', 'server', 'pairingCode']);
    assert.equal(foreign.redeem(code), null);
    const grant = second.redeem(code);
    assert.equal(first.redeem(code), null);
    assert.match(grant.token, /^[\w-]{43}$/);
    assert.notEqual(grant.token, code);
    assert.equal(foreign.reserve(grant.token), null);
    assert.equal(first.reserve(code), null);
    assert.equal(first.redeem(grant.token), null);
    const a = second.reserve(grant.token);
    const b = first.reserve(grant.token);
    assert.notEqual(a.artifactId, b.artifactId);
    assert.equal(first.ownerOf(a.artifactId), ownerId);
    assert.equal(foreign.ownerOf(a.artifactId), null);
    db.close();
    db = new DatabaseSync(file);
    const restarted = openStore(db);
    assert.equal(restarted.ownerOf(b.artifactId), ownerId);
    assert.ok(restarted.reserve(grant.token));
    assert.equal(restarted.revoke(pairingId), true);
    assert.equal(second.reserve(grant.token), null);
    assert.equal(second.revoke(pairingId), false);
    assert.equal(second.ownerOf(a.artifactId), ownerId);
    const stale = second.issue(input());
    worker
      .prepare('UPDATE pulse_upload_pairings SET code_expires = unixepoch() WHERE id = ?')
      .run(stale.pairingId);
    assert.equal(restarted.redeem(codeOf(stale.link)), null);
    const expiredGrant = firstIssue(restarted);
    worker
      .prepare('UPDATE pulse_upload_pairings SET grant_expires = unixepoch() WHERE id = ?')
      .run(expiredGrant.pairingId);
    assert.equal(restarted.reserve(expiredGrant.token), null);
    const withdrawn = second.issue(input());
    restarted.revoke(withdrawn.pairingId);
    assert.equal(second.redeem(codeOf(withdrawn.link)), null);
  } finally {
    db.close();
    worker.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function firstIssue(store) {
  const { pairingId, link } = store.issue(input());
  return { pairingId, ...store.redeem(codeOf(link)) };
}

test('public routes issue a scoped token; a completed upload carries only server-side owner context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pv-paired-transfer-'));
  const db = new DatabaseSync(':memory:');
  const app = Fastify({ logger: false });
  const store = openStore(db);
  const prefix = '/pulsevault';
  const verified = createCapabilityAuthorize(
    (kid) => (kid === signing.keyId ? signing.secret : null),
    signing,
  );
  const completions = [];
  try {
    await app.register(pulseVault, {
      prefix,
      pairedReservations: store,
      storage: createLocalStorage({ workspaceDir: dir }),
      authorize: verified,
      maxUploadSize: 10000,
      issueViewLink: createViewLinkIssuer({ ...signing, expirySeconds: 600 }),
      onUploadComplete: (_req, ctx) => {
        completions.push(ctx);
      },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const req = (operation, token) =>
      fetch(base + prefix + '/pairings/' + operation, {
        method: 'POST',
        headers: token ? auth(token) : {},
      });
    assert.equal(
      (await (await fetch(base + prefix + '/capabilities')).json()).pairedReservations,
      true,
    );
    const { link } = store.issue({ ...input(), form: 'https' });
    const url = new URL(link);
    const code = new URLSearchParams(url.hash.slice(1)).get('pairingCode');
    assert.equal(url.pathname, '/pulse/open');
    assert.equal(url.search, '');
    assert.equal((await req('redeem?token=' + code)).status, 401);
    const replies = await Promise.all([req('redeem', code), req('redeem', code)]);
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, 403]);
    const response = replies.find((r) => r.ok);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const grant = await response.json();
    assert.deepEqual(Object.keys(grant).sort(), ['expiresAt', 'server', 'token']);
    const reserved = await req('reservations', grant.token);
    assert.equal(reserved.status, 201);
    const a = await reserved.json();
    assert.equal(a.server, server);
    assert.deepEqual(Object.keys(a).sort(), ['artifactId', 'expiresAt', 'server', 'token']);
    const claims = JSON.parse(Buffer.from(a.token.split('.')[0], 'base64url'));
    assert.equal(claims.exp, a.expiresAt);
    assert.deepEqual(Object.keys(claims).sort(), ['artifactId', 'exp', 'iat', 'issuer', 'kid', 'use']);
    assert.equal(claims.use, 'paired-upload');
    await assert.rejects(verified({ headers: { authorization: 'Bearer ' + a.token } },
      { phase: 'create', artifactId: a.artifactId, kind: 'video' }), /owner unavailable/);
    assert.equal((await req('reservations', a.token)).status, 403);
    const create = (artifactId, token, extra = {}) =>
      tusCreate(base, prefix, {
        artifactId,
        filename: 'clip.mp4',
        size: 100,
        headers: auth(token),
        ...extra,
      });
    assert.equal((await create(a.artifactId, grant.token)).status, 403);
    assert.equal((await create(randomUUID(), a.token)).status, 403);
    const b = await (await req('reservations', grant.token)).json();
    assert.equal(
      (
        await create(b.artifactId, a.token, {
          filename: 'clip.vtt',
          kind: 'captions',
          relatedTo: a.artifactId,
        })
      ).status,
      403,
    );
    await uploadFull(base, prefix, { artifactId: a.artifactId, headers: auth(a.token) });
    assert.deepEqual(completions[0].context, { ownerId });
    const captionId = randomUUID();
    await uploadFull(base, prefix, {
      artifactId: captionId,
      relatedTo: a.artifactId,
      kind: 'captions',
      filename: 'clip.vtt',
      body: Buffer.from('WEBVTT\n'),
      headers: auth(a.token),
    });
    assert.deepEqual(completions[1].context, { ownerId });
    const artifactUrl = base + prefix + '/artifacts/' + a.artifactId;
    const result = await fetch(artifactUrl + '/view-link', {
      method: 'POST',
      headers: auth(a.token),
    });
    assert.equal(result.status, 200);
    const view = await result.json();
    assert.equal((await fetch(artifactUrl, { headers: auth(view.token) })).status, 200);
    assert.equal((await fetch(artifactUrl + '/status', { headers: auth(view.token) })).status, 200);
    const status = await (await fetch(artifactUrl + '/status', { headers: auth(a.token) })).json();
    assert.ok(!Object.hasOwn(status, 'context'));
    assert.ok(!JSON.stringify(status).includes(ownerId));
  } finally {
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('enrollment accepts only secure bases and loopback development URLs', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const base of [
      'http://192.168.1.1/v',
      'http://2130706433',
      'http://127.1',
      'http://example.test/v',
      'https://user@example.test',
      'https://example.test/v#',
      'https://example.test/v?q',
    ]) {
      assert.throws(() => openStore(db, base));
    }
    for (const base of ['http://127.0.0.1/v', 'http://[::1]/v', 'http://localhost/v'])
      assert.ok(openStore(db, base));
  } finally {
    db.close();
  }
});
