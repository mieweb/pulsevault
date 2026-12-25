import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeMp4, tusCreate, uploadFull } from "../../test/helpers.mjs";
import { buildServer } from "./server.mjs";
import { DAY, PULSE_BYTES, PublishQuota } from "./quota.mjs";

async function isolatedHost(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "pulse-home-test-"));
  const env = { PULSEVAULT_ISSUER: "https://vault.example.org", PULSEVAULT_SECRET: "fixture-only",
    PULSEVAULT_DATA_DIR: dir, PULSEVAULT_TRUSTED_PROXY: "127.0.0.1" };
  let app;
  const host = {
    dir,
    get core() { return app.pulseVaultCore; },
    async start() {
      if (app) await app.close();
      app = await buildServer(env);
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
