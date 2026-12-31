import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLocalStorage, issueCapabilityToken } from "@mieweb/pulsevault";
import { BLUE_CARD, RED_CARD, titleCardMp4, makeMp4, tusCreate, tusPatch, uploadFull } from "../../test/helpers.mjs";
import { buildServer } from "./server.mjs";
import { DAY, PULSE_BYTES, PublishQuota } from "./quota.mjs";

async function isolatedHost(t, settings = {}, availableBytes) {
  const dir = await mkdtemp(path.join(tmpdir(), "pulse-home-test-"));
  const env = { PULSEVAULT_ISSUER: "https://vault.example.org", PULSEVAULT_SECRET: "fixture-only",
    PULSEVAULT_DATA_DIR: dir, PULSEVAULT_TRUSTED_PROXY: "127.0.0.1", ...settings };
  let app;
  const host = {
    dir,
    owner(artifactId) {
      const token = issueCapabilityToken(artifactId, env.PULSEVAULT_SECRET, {
        keyId: "demo-1", issuer: env.PULSEVAULT_ISSUER,
      });
      return { Authorization: "Bearer " + token };
    },
    async stop() {
      if (app) await app.close();
      app = undefined;
    },
    get core() { return app.pulseVaultCore; },
    async start(replies = "false") {
      if (app) await app.close();
      app = await buildServer({ ...env, PULSEVAULT_VIDEO_REPLIES: replies }, availableBytes);
      return app.listen({ port: 0, host: "127.0.0.1" });
    },
  };
  t.after(async () => { if (app) await app.close(); await rm(dir, { recursive: true, force: true }); });
  return host;
}

test("two Pulse starts per source address, across concurrent requests and a restart", async (t) => {
  const host = await isolatedHost(t);
  const dir = host.dir;
  let url = await host.start();
  const capabilities = await (await fetch(url + "/pulsevault/capabilities")).json();
  assert.equal(capabilities.anonymousReservations, true);
  assert.equal(capabilities.maxUploadSize, PULSE_BYTES);

  async function reserve() {
    const reply = await fetch(url + "/pulsevault/reservations", { method: "POST" });
    assert.equal(reply.status, 201);
    assert.equal(reply.headers.get("set-cookie"), null);
    const reservation = await reply.json();
    assert.ok(reservation.token && reservation.expiresAt > Date.now() / 1000);
    return reservation;
  }
  function create(pulse, kind, length, ip = "192.0.2.1", artifactId = kind === "video" ? pulse.artifactId : randomUUID()) {
    const metadata = { kind, artifactId, filename: kind === "video" ? "video.mp4" : "captions.vtt" };
    if (kind !== "video") metadata.relatedTo = pulse.artifactId;
    const header = Object.entries(metadata).map(([k, v]) => k + " " + Buffer.from(v).toString("base64")).join(",");
    return fetch(url + "/pulsevault/upload", { method: "POST", headers: {
      authorization: "Bearer " + pulse.token, "Tus-Resumable": "1.0.0", "Upload-Length": String(length),
      "Upload-Metadata": header, "X-Forwarded-For": ip,
    }});
  }
  const [first, second, third] = await Promise.all([reserve(), reserve(), reserve()]);
  const captionId = randomUUID();
  const caption = await create(first, "captions", 12, "192.0.2.1", captionId);
  assert.equal(caption.status, 201);
  assert.equal((await create(first, "video", PULSE_BYTES - 11)).status, 413);
  const accepted = await create(first, "video", PULSE_BYTES - 12);
  assert.equal(accepted.status, 201);
  const resumePath = accepted.headers.get("location");
  const simultaneous = await Promise.all([create(second, "video", 10), create(third, "video", 10)]);
  assert.deepEqual(simultaneous.map(r => r.status).sort(), [201, 429]);
  const blocked = simultaneous[0].status === 429 ? second : third;
  const limited = simultaneous.find(r => r.status === 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  await t.test("an idle create with a lost Location reuses its family’s start and bytes", async () => {
    const resource = new URL(caption.headers.get("location"), url);
    const headers = { authorization: "Bearer " + first.token, "Tus-Resumable": "1.0.0" };
    const part = await fetch(resource, { method: "PATCH", headers: { ...headers,
      "Upload-Offset": "0", "Content-Type": "application/offset+octet-stream" }, body: "WEB" });
    assert.equal(part.status, 204);
    assert.equal((await create(first, "captions", 12, "192.0.2.1", captionId)).status, 409);
    const idle = new Date(Date.now() - 301_000);
    await utimes(path.join(dir, ".pulsevault", captionId + ".json"), idle, idle);
    await utimes(path.join(dir, "captions", captionId + ".vtt"), idle, idle);

    const otherFamily = simultaneous[0].status === 201 ? second : third;
    assert.equal((await create(otherFamily, "captions", 12, "192.0.2.1", captionId)).status, 409);
    assert.equal((await fetch(resource, { method: "HEAD", headers })).headers.get("upload-offset"), "3");
    // This IP has spent both starts and the family has reserved exactly 10 MiB.
    const replacement = await create(first, "captions", 12, "192.0.2.1", captionId);
    assert.equal(replacement.status, 201);
    const head = await fetch(new URL(replacement.headers.get("location"), url), { method: "HEAD", headers });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("upload-offset"), "0");
  });
  url = await host.start();
  assert.equal((await create(blocked, "video", 10)).status, 429);
  assert.equal((await create(blocked, "video", 10, "192.0.2.2")).status, 201);
  assert.equal((await fetch(new URL(resumePath, url), { method: "HEAD", headers: {
    authorization: "Bearer " + first.token, "Tus-Resumable": "1.0.0",
  }})).status, 200);
});

test("marked MP4s retain their bytes and legacy publications share the same allowance", async (t) => {
  const host = await isolatedHost(t);
  let url = await host.start();
  const prefix = "/pulsevault";
  const capabilities = await (await fetch(url + prefix + "/capabilities")).json();
  assert.equal(capabilities.singleFileMp4, true);
  async function reserve() {
    const reply = await fetch(url + prefix + "/reservations", { method: "POST" });
    assert.equal(reply.status, 201);
    const { artifactId, token } = await reply.json();
    return { artifactId, headers: { Authorization: "Bearer " + token } };
  }
  const marked = await reserve();
  const body = makeMp4(4096);
  const checksum = "sha256:" + createHash("sha256").update(body).digest("hex");
  assert.equal((await tusCreate(url, prefix, { ...marked, filename: "pulse.mp4", kind: "video",
    pulseFormat: "mp4-v1", size: PULSE_BYTES + 1 })).status, 413);
  await uploadFull(url, prefix, { ...marked, body, checksum, kind: "video", pulseFormat: "mp4-v1" });
  const artifactPath = prefix + "/artifacts/" + marked.artifactId;
  const link = await fetch(url + artifactPath + "/view-link", { method: "POST", headers: marked.headers });
  assert.equal(link.status, 200);
  assert.equal(link.headers.get("Pulse-Preview"), null, "no artwork, ordinary link");
  const { token: viewToken } = await link.json();

  const legacy = await reserve();
  await uploadFull(url, prefix, { ...legacy, kind: "video" });
  const captionId = randomUUID();
  await uploadFull(url, prefix, { artifactId: captionId, relatedTo: legacy.artifactId, kind: "captions",
    filename: "captions.vtt", body: Buffer.from("WEBVTT\n\n"), headers: legacy.headers });

  url = await host.start();
  const pulse = await host.core.getPulse(marked.artifactId);
  assert.equal(pulse.video.pulseFormat, "mp4-v1");
  assert.equal(pulse.thumbnail, undefined);
  assert.equal(pulse.captions, undefined);
  const playback = await fetch(url + artifactPath + "?token=" + encodeURIComponent(viewToken));
  assert.equal(playback.status, 200);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()), body);
  const previous = await host.core.getPulse(legacy.artifactId);
  assert.equal(previous.video.pulseFormat, undefined);
  assert.equal(previous.captions.artifactId, captionId);
  const third = await reserve();
  assert.equal((await tusCreate(url, prefix, { ...third, filename: "pulse.mp4", kind: "video",
    pulseFormat: "mp4-v1", size: body.length })).status, 429);
});

test("startup counts legacy families, duplicate sidecars and resumable bytes exactly once", async (t) => {
  const host = await isolatedHost(t, { PULSEVAULT_MAX_STORED_BYTES: PULSE_BYTES + 2000 });
  await host.start();
  await host.stop();
  const db = new DatabaseSync(path.join(host.dir, ".publish-quota.sqlite"));
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS active_kind ON artifacts(anchor, kind) WHERE state!='removed'");
  db.close();
  const local = createLocalStorage({ workspaceDir: host.dir });
  const video = randomUUID();
  const pending = randomUUID();
  // Pre-ledger media may lack TUS records and include several files of the same kind.
  for (const [id, kind, ext, bytes] of [
    [video, "video", ".mp4", PULSE_BYTES - 100],
    [randomUUID(), "captions", ".vtt", 30],
    [randomUUID(), "captions", ".vtt", 50],
  ]) {
    const key = await local.reserveUpload({ artifactId: id, kind, ext, filename: "file" + ext,
      relatedTo: id === video ? undefined : video });
    await writeFile(path.join(host.dir, key), Buffer.alloc(bytes));
    await local.markReady(id);
  }
  const id = await local.reserveUpload({ artifactId: pending, kind: "video", ext: ".mp4", filename: "clip.mp4" });
  await local.datastore.create({ id, size: 1000, offset: 0 });

  let url = await host.start();
  const create = (size, relatedTo, kind = "video") => {
    const artifactId = randomUUID();
    return tusCreate(url, "/pulsevault", { artifactId, relatedTo, size, kind,
      filename: { video: "video.mp4", captions: "captions.vtt", thumbnail: "cover.jpg" }[kind],
      headers: host.owner(relatedTo ?? artifactId) });
  };
  assert.equal((await create(21, video, "thumbnail")).status, 413);
  assert.equal((await create(1, video, "captions")).status, 409);
  assert.equal((await create(1021)).status, 507);
  assert.equal((await create(500)).status, 201);
  url = await host.start();
  assert.equal((await create(500)).status, 201);
  // Both IP starts have been spent. Adding to an existing family is still allowed.
  assert.equal((await create(20, video, "thumbnail")).status, 201);
  assert.equal((await create(1, pending, "captions")).status, 507);
});

test("startup preserves partial media without TUS metadata and skips missing bytes", async (t) => {
  const host = await isolatedHost(t, { PULSEVAULT_MAX_STORED_BYTES: 1024 });
  const local = createLocalStorage({ workspaceDir: host.dir });
  const partial = randomUUID();
  const reserve = artifactId => local.reserveUpload({ artifactId, kind: "video", ext: ".mp4", filename: "clip.mp4" });
  const key = await reserve(partial);
  await writeFile(path.join(host.dir, key), makeMp4(1024));
  const missing = await reserve(randomUUID());
  await local.datastore.create({ id: missing, size: 40, offset: 0 });
  await rm(path.join(host.dir, missing));
  const url = await host.start();
  assert.ok(await local.describeArtifact(partial));
  const id = randomUUID();
  assert.equal((await tusCreate(url, "/pulsevault", { artifactId: id, kind: "video",
    size: 1, filename: "file.mp4", headers: host.owner(id) })).status, 507);
});

test("startup releases a deleted ready reply and removes its playback listing", async (t) => {
  const host = await isolatedHost(t, { PULSEVAULT_MAX_STORED_BYTES: 2048 });
  let url = await host.start("true");
  const prefix = "/pulsevault";
  const parent = randomUUID();
  const pathFor = id => url + prefix + "/artifacts/" + id;
  async function publish(artifactId, headers) {
    await uploadFull(url, prefix, { artifactId, headers, kind: "video" });
    const share = await fetch(pathFor(artifactId) + "/view-link", { method: "POST", headers });
    assert.equal(share.status, 200);
    return (await share.json()).token;
  }
  const view = await publish(parent, host.owner(parent));
  const headers = { Authorization: "Bearer " + view };
  const list = async () => (await (await fetch(pathFor(parent) + "/replies", { headers })).json()).replies;
  const reservation = await fetch(pathFor(parent) + "/replies", { method: "POST",
    headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ atMs: 42 }) });
  const child = await reservation.json();
  await publish(child.artifactId, { Authorization: "Bearer " + child.token });
  assert.equal((await list()).length, 1);
  await host.stop();
  // Simulate a stop between the storage removal and the quota transaction.
  const local = createLocalStorage({ workspaceDir: host.dir });
  assert.equal(await local.remove(child.artifactId), true);
  url = await host.start("true");
  assert.deepEqual(await list(), []);
  const replacement = randomUUID();
  await publish(replacement, { ...host.owner(replacement), "X-Forwarded-For": "192.0.2.77" });
});

test("the rolling window, refunds and stored byte budget use actual upload admissions", () => {
  const ledger = new PublishQuota(":memory:", { storageBytes: 100, minFreeBytes: 100 });
  const admit = (anchor, time, bytes = 10) => ledger.admit({
    id: anchor, anchor, kind: "video", bytes, now: time, freeBytes: 1000, client: "fixture",
  });
  try {
    admit("not-created", 0);
    ledger.release("not-created", 0);
    admit("first", 0);
    ledger.confirm("first");
    ledger.release("first", 10);
    admit("second", 60, 50);
    ledger.confirm("second");
    assert.throws(() => admit("too-early", DAY - 1), e => e.statusCode === 429 && e.retryAfter === 1);
    assert.throws(() => admit("no-space", DAY, 51), e => e.statusCode === 507);
    admit("third", DAY, 50);
    ledger.confirm("third");
  } finally { ledger.close(); }
});

test("free space reserves only the unwritten remainder while storage charges the full length", (t) => {
  const quota = new PublishQuota(":memory:", { storageBytes: 100, minFreeBytes: 100 });
  t.after(() => quota.close());
  const admit = (id, bytes, freeBytes) => quota.admit({
    id, anchor: id, kind: "video", bytes, freeBytes, now: 0, client: "fixture",
  });
  const noSpace = error => error.statusCode === 507;
  admit("a", 80, 200);
  quota.confirm("a");
  quota.progress("a", 60);
  assert.throws(() => admit("b", 20, 139), noSpace);
  assert.throws(() => admit("b", 21, 1000), noSpace);
  admit("b", 20, 140);
  quota.release("b", 0);
  quota.release("a", 0);
  admit("a", 80, 200);
  assert.throws(() => admit("b", 20, 140), noSpace);
});

test("PATCH progress counts toward free space immediately and after restart", async (t) => {
  let free = 2148;
  const host = await isolatedHost(t, { PULSEVAULT_MIN_FREE_BYTES: 100 }, () => free);
  const id = randomUUID();
  const headers = host.owner(id);
  let url = await host.start();
  const sidecar = (size, kind, filename) => tusCreate(url, "/pulsevault", {
    artifactId: randomUUID(), relatedTo: id, kind, size, filename, headers,
  });
  const create = await tusCreate(url, "/pulsevault", { artifactId: id, kind: "video",
    size: 1024, filename: "clip.mp4", headers });
  assert.equal(create.status, 201);
  const location = new URL(create.headers.get("location"), url).pathname;
  assert.equal((await tusPatch(url + location, 0, makeMp4(512), headers)).status, 204);
  free -= 512;
  assert.equal((await sidecar(1025, "captions", "clip.vtt")).status, 507);
  assert.equal((await sidecar(512, "captions", "clip.vtt")).status, 201);
  url = await host.start();
  assert.equal((await sidecar(513, "thumbnail", "clip.jpg")).status, 507);
  assert.equal((await sidecar(512, "thumbnail", "clip.jpg")).status, 201);
  assert.equal((await tusPatch(url + location, 512, makeMp4(512), headers)).status, 204);
  free -= 512;
  assert.equal((await sidecar(1, "project", "clip.pulse")).status, 507);
});

test("an active family keeps its start after a day without using a new IP slot", (t) => {
  const quota = new PublishQuota(":memory:", { storageBytes: 1000, minFreeBytes: 1 });
  t.after(() => quota.close());
  function add(id, now, anchor = id) {
    quota.admit({ id, anchor, kind: id === anchor ? "video" : "captions", bytes: 10,
      client: "fixture", now, freeBytes: 1000 });
    quota.confirm(id);
    quota.ready(id);
  }
  add("old", 0);
  quota.prune(DAY, DAY);
  add("first", DAY);
  add("second", DAY);
  add("captions", DAY, "old");
  assert.throws(() => add("third", DAY), e => e.statusCode === 429);
  quota.release("old", DAY);
  quota.prune(DAY, DAY);
  add("old", DAY);
  quota.release("old", DAY);
  quota.release("captions", DAY);
  quota.prune(DAY, DAY);
  assert.throws(() => add("old", DAY), e => e.statusCode === 429);
});

test("a reply can be published through the last second of owner clock tolerance", (t) => {
  const quota = new PublishQuota(":memory:", { storageBytes: 1000, minFreeBytes: 1 });
  t.after(() => quota.close());
  for (const id of ["reply", "pending"]) {
    quota.issue({ id, client: "fixture", now: 0, expires: 3600, replyTo: { artifactId: "parent", atMs: 80 } });
  }
  quota.admit({ id: "reply", anchor: "reply", kind: "video", bytes: 10,
    client: "fixture", now: 1, freeBytes: 1000 });
  quota.confirm("reply");
  quota.ready("reply");
  quota.prune(3630, DAY);
  assert.equal(quota.reserved("reply"), true);
  quota.publishReply("reply", DAY);
  quota.prune(3631, DAY);
  assert.equal(quota.reserved("reply"), false);
  assert.equal(quota.reserved("pending"), false);
  assert.deepEqual(quota.replies("parent", 100, 3631).map(row => row.artifactId), ["reply"]);
  assert.equal(quota.db.prepare("SELECT COUNT(*) AS n FROM video_replies").get().n, 1);
});

test("reply access follows each original link, only finished publications appear, and the switch preserves playback", async (t) => {
  const host = await isolatedHost(t);
  const prefix = "/pulsevault";
  let base = await host.start("true");
  const api = (path, init) => fetch(base + prefix + path, init);
  const auth = token => ({ Authorization: "Bearer " + token });
  const video = item => "/artifacts/" + item.artifactId;
  async function publish(item, ip = "192.0.2.5") {
    await uploadFull(base, prefix, { artifactId: item.artifactId, kind: "video",
      headers: { ...auth(item.token), "X-Forwarded-For": ip } });
  }
  async function share(item) {
    const res = await api(video(item) + "/view-link", { method: "POST", headers: auth(item.token) });
    assert.equal(res.status, 200);
    return (await res.json()).token;
  }
  const get = (parent, token, query = "") => api(video(parent) + "/replies" + query, { headers: auth(token) });
  const post = (parent, token, data) => api(video(parent) + "/replies", {
    method: "POST", headers: { ...auth(token), "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const root = await (await api("/reservations", { method: "POST" })).json();
  assert.equal((await (await api("/capabilities")).json()).videoReplies, true);
  assert.equal((await get(root, root.token)).status, 403);
  await publish(root);
  const view = await share(root);
  for (const method of ["GET", "POST"]) {
    const res = await api(video(root) + "/replies", { method, headers: { ...auth(view), "Pulse-Client": "Pulse/1; protocol=1" } });
    assert.equal(res.status, 426);
    assert.equal(res.headers.get("protocol-version"), "2");
  }
  assert.equal((await api(video(root) + "/replies")).status, 403);
  assert.equal((await get(root, view + "bad")).status, 403);
  assert.equal((await get(root, root.token)).status, 403);
  assert.equal((await post(root, root.token, { atMs: 1 })).status, 403);
  for (const data of [null, {}, { atMs: -1 }, { atMs: "3" }, { atMs: 0.5 },
      { atMs: 2147483648 }, { atMs: 0, artifactId: root.artifactId }]) {
    assert.equal((await post(root, view, data)).status, 400);
  }
  for (const cursor of ["-1", "0", "2.5", "3&before=4", "9007199254740992"]) {
    assert.equal((await get(root, view, "?before=" + cursor)).status, 400);
  }
  const reservation = await post(root, view, { atMs: 1648 });
  assert.equal(reservation.status, 201);
  const child = await reservation.json();
  assert.deepEqual(child.replyTo, { artifactId: root.artifactId, atMs: 1648 });
  assert.notEqual(child.artifactId, root.artifactId);
  assert.equal((await get(child, view)).status, 403);
  assert.deepEqual(await (await get(root, view)).json(), { replies: [] });
  await publish(child);
  assert.deepEqual(await (await get(root, view)).json(), { replies: [] });
  await share(child);
  await share(child);
  const listing = await get(root, view);
  assert.match(listing.headers.get("cache-control"), /no-store/);
  const page = await listing.json();
  assert.equal(page.replies.length, 1);
  const item = page.replies[0];
  assert.deepEqual(Object.keys(item).sort(), ["artifactId", "atMs", "token"]);
  assert.equal(item.artifactId, child.artifactId);
  assert.equal(item.atMs, 1648);
  assert.notEqual(item.token, child.token);
  assert.equal((await api(video(child) + "?token=" + item.token)).status, 200);
  assert.equal((await api(video(child), { method: "DELETE", headers: auth(item.token) })).status, 403);
  assert.equal((await get(root, item.token)).status, 403);
  assert.equal((await post(root, item.token, { atMs: 1 })).status, 403);
  const nested = await (await post(child, item.token, { atMs: 0 })).json();
  // A third video from the original IP is still over quota, including in a nested thread.
  assert.equal((await tusCreate(base, prefix, { artifactId: nested.artifactId, kind: "video",
    filename: "child.mp4", size: 1024, headers: { ...auth(nested.token), "X-Forwarded-For": "192.0.2.5" } })).status, 429);
  await publish(nested, "192.0.2.7");
  await share(nested);
  assert.equal((await (await get(child, item.token)).json()).replies[0].artifactId, nested.artifactId);
  assert.equal((await (await get(root, view)).json()).replies.length, 1);
  const pending = await (await post(child, item.token, { atMs: 333 })).json();
  base = await host.start("false");
  assert.equal((await (await api("/capabilities")).json()).videoReplies, undefined);
  assert.equal((await get(root, view)).status, 404);
  assert.equal((await post(root, view, { atMs: 1 })).status, 404);
  assert.equal((await api(video(root) + "?token=" + view)).status, 200);
  assert.equal((await api(video(child) + "?token=" + item.token)).status, 200);
  await publish(pending, "192.0.2.7");
  await share(pending);
  assert.equal((await get(child, item.token)).status, 404);
  base = await host.start("true");
  assert.deepEqual((await (await get(child, item.token)).json()).replies.map(r => r.atMs), [333, 0]);
  assert.equal((await (await get(root, await share(root))).json()).replies[0].artifactId, child.artifactId);
  const removed = await api(video(child), { method: "DELETE", headers: auth(child.token) });
  assert.ok(removed.ok);
  assert.deepEqual(await (await get(root, view)).json(), { replies: [] });
  assert.equal((await get(child, item.token)).status, 404);
});

test("thread cursors are stable across new reservations and expired entries are hidden", () => {
  const quota = new PublishQuota(":memory:", { storageBytes: 100000, minFreeBytes: 1 });
  try {
    function add(n) {
      const id = "child-" + n;
      const client = "author-" + n;
      quota.issue({ id, client, now: 0, expires: 60, replyTo: { artifactId: "parent", atMs: n } });
      quota.admit({ id, anchor: id, client, kind: "video", now: 1, freeBytes: 100000, bytes: 1 });
      quota.ready(id);
      quota.publishReply(id, 100);
    }
    for (let i = 0; i < 52; i++) add(i);
    const page = quota.replies("parent", Number.MAX_SAFE_INTEGER, 3);
    assert.equal(page.length, 51);
    assert.equal(page[0].atMs, 51);
    add(52);
    quota.prune(70, 100);
    assert.deepEqual(quota.replies("parent", page[49].sequence, 71).map(row => row.atMs), [1, 0]);
    assert.deepEqual(quota.replies("parent", Number.MAX_SAFE_INTEGER, 100), []);
  } finally { quota.close(); }
});

test("protocol rejections consume the same per-route allowance before parsing the body", async (t) => {
  const host = await isolatedHost(t);
  const base = await host.start("true");
  const thread = "/pulsevault/artifacts/" + randomUUID() + "/replies";
  for (const [path, method, limit] of [
    ["/pulsevault/reservations", "POST", 30], [thread, "POST", 30], [thread, "GET", 60],
  ]) {
    const old = await fetch(base + path, {
      method,
      headers: { "Pulse-Client": "Pulse/1; protocol=1", "Content-Type": "application/json" },
      body: method === "POST" ? "invalid JSON" : undefined,
    });
    assert.equal(old.status, 426);
    assert.equal(old.headers.get("x-ratelimit-remaining"), String(limit - 1));
    const current = await fetch(base + path, { method });
    assert.equal(current.headers.get("x-ratelimit-remaining"), String(limit - 2));
  }
});

test("thread and page limits apply before authorization, per route and client, independently of playback", async (t) => {
  const host = await isolatedHost(t);
  const base = await host.start("true");
  const video = "/pulsevault/artifacts/" + randomUUID();
  const request = (path, method = "GET", ip = "192.0.2.9") =>
    fetch(base + path, { method, headers: { "X-Forwarded-For": ip } });
  for (const [path, method, max, status] of [
    ["/", "GET", 60, 200], ["/publish.js", "GET", 60, 200],
    [video + "/replies", "GET", 60, 403], [video + "/replies", "POST", 30, 403],
  ]) {
    for (let i = 0; i < max; i++) {
      const response = await request(path, method);
      assert.equal(response.status, status);
      await response.arrayBuffer();
    }
    const denied = await request(path, method);
    assert.equal(denied.status, 429);
    assert.ok(Number(denied.headers.get("retry-after")) > 0);
    assert.equal((await request(path, method, "192.0.2.10")).status, status);
  }
  assert.equal((await request("/pulsevault/artifacts/" + randomUUID() + "/replies")).status, 429);
  assert.notEqual((await request(video)).status, 429);
  assert.equal((await request("/pulsevault/reservations", "POST")).status, 201);
});

test("the first preview serves only the selected title card, per publication and across restarts", async (t) => {
  const host = await isolatedHost(t);
  let url = await host.start();
  const prefix = "/pulsevault";
  const origin = "https://vault.example.org";
  async function publish(jpeg, reservation) {
    const { artifactId, token } = reservation ?? await (await fetch(url + prefix + "/reservations", { method: "POST" })).json();
    const headers = { Authorization: "Bearer " + token };
    const body = titleCardMp4(jpeg);
    await uploadFull(url, prefix, { artifactId, body, kind: "video", name: "PRIVATE DRAFT TITLE", headers, pulseFormat: "mp4-v1" });
    const path = prefix + "/artifacts/" + artifactId;
    const result = await fetch(url + path + "/view-link", { method: "POST", headers });
    assert.equal(result.status, 200);
    const view = await result.json();
    assert.deepEqual(Object.keys(view).sort(), ["expiresAt", "token"]);
    const key = result.headers.get("Pulse-Preview");
    assert.match(key, /^[A-Za-z0-9_-]{16,256}$/);
    const pagePath = prefix + "/previews/" + key;
    const imagePath = pagePath + "/image.jpg";
    const page = await fetch(url + pagePath);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.headers.get("cache-control"), /no-store/);
    const html = await page.text();
    assert.ok(html.includes(`property="og:image" content="${origin}${imagePath}"`));
    assert.ok(html.includes(`property="og:url" content="${origin}${pagePath}"`));
    assert.ok(html.includes(`property="og:image:width" content="${jpeg === RED_CARD ? 24 : 32}"`));
    assert.ok(!html.includes(view.token) && !html.includes(token) && !html.includes("PRIVATE DRAFT TITLE"));
    const image = await fetch(url + imagePath);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/jpeg");
    assert.equal((await host.core.getPulse(artifactId)).thumbnail, undefined, "no second stored copy");
    assert.match(image.headers.get("cache-control"), /no-store/);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
    assert.equal((await fetch(url + path + "/poster")).status, 401);
    assert.equal((await fetch(url + path + "?token=" + key)).status, 403);
    assert.equal((await fetch(url + path + "/poster?token=" + key)).status, 403);
    const poster = await fetch(url + path + "/poster?token=" + view.token);
    assert.deepEqual(Buffer.from(await poster.arrayBuffer()), jpeg);
    const download = await fetch(url + path + "?token=" + view.token);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), body);
    return { pagePath, imagePath, path, artifactId, token, headers, view };
  }
  const first = await publish(RED_CARD);
  const retry = await fetch(url + first.path + "/view-link", { method: "POST", headers: first.headers });
  const retryKey = retry.headers.get("Pulse-Preview");
  assert.ok(retryKey);
  const retryImage = await fetch(url + prefix + "/previews/" + retryKey + "/image.jpg");
  assert.deepEqual(Buffer.from(await retryImage.arrayBuffer()), RED_CARD);
  const second = await publish(BLUE_CARD);
  assert.notEqual(first.pagePath, second.pagePath);
  url = await host.start();
  assert.deepEqual(Buffer.from(await (await fetch(url + first.imagePath)).arrayBuffer()), RED_CARD);
  assert.deepEqual(Buffer.from(await (await fetch(url + second.imagePath)).arrayBuffer()), BLUE_CARD);
  assert.equal((await fetch(url + first.path, { method: "DELETE", headers: first.headers })).status, 204);
  assert.equal((await fetch(url + first.pagePath)).status, 404);
  const replacement = await publish(BLUE_CARD, first);
  assert.notEqual(replacement.pagePath, first.pagePath);
  assert.equal((await fetch(url + first.imagePath)).status, 404);
  const later = Math.max(second.view.expiresAt, replacement.view.expiresAt) * 1000;
  t.mock.method(Date, "now", () => later);
  assert.equal((await fetch(url + second.pagePath)).status, 404);
  assert.equal((await fetch(url + replacement.imagePath)).status, 404);
});

test("a private upload with embedded artwork has an authorized poster but no public preview", async (t) => {
  const host = await isolatedHost(t);
  const url = await host.start();
  const artifactId = randomUUID();
  const headers = host.owner(artifactId);
  await uploadFull(url, "/pulsevault", { artifactId, body: titleCardMp4(RED_CARD), headers, pulseFormat: "mp4-v1" });
  const path = url + "/pulsevault/artifacts/" + artifactId;
  const response = await fetch(path + "/view-link", { method: "POST", headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Pulse-Preview"), null);
  assert.equal((await fetch(url + "/pulsevault/previews/" + artifactId)).status, 404);
  const poster = await fetch(path + "/poster", { headers });
  assert.deepEqual(Buffer.from(await poster.arrayBuffer()), RED_CARD);
});
