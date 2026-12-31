// Exercise real incoming and outgoing streams. Request-only simulations miss
// Hono's Node bindings, TUS offsets, and duplicate replies from the host.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAdaptorServer } from "@hono/node-server";
import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import legacyPlugin, { mxVault, pulseVault } from "../dist/app.js";
import {
  createCapabilityAuthorize,
  createLocalStorage,
  createMp4Sniffer,
  createMXVaultCore,
  createViewLinkIssuer,
  issueCapabilityToken,
} from "../dist/core.js";
import { mxVaultHono } from "../dist/hono.js";
import { makeMp4, tusCreate, tusPatch } from "./helpers.mjs";

async function listen(t, adapter, options) {
  if (adapter === "Fastify") {
    const app = Fastify();
    t.after(() => app.close());
    app.get("/health", () => "ok");
    await app.register(mxVault, options);
    assert.equal(app.mxVault, options.storage);
    assert.equal(typeof app.mxVaultCore.getStatus, "function");
    return app.listen({ host: "127.0.0.1", port: 0 });
  }

  await options.storage.initialize();
  const core = createMXVaultCore(options);
  let server;
  if (adapter === "Hono") {
    const app = new Hono();
    app.use("*", mxVaultHono(core));
    app.get("/health", (c) => c.text("ok"));
    server = createAdaptorServer({ fetch: app.fetch });
  } else {
    const app = express();
    app.use(core.handler);
    app.get("/health", (_req, res) => res.send("ok"));
    server = createServer(app);
  }
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await core.shutdown();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

for (const adapter of ["Fastify", "Connect", "Hono"]) {
  test(`${adapter}: both prefixes share authorization, uploads, views, and one lifecycle`, async (t) => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "mxvault-alias-"));
    const storage = createLocalStorage({ workspaceDir });
    const secret = "test-only";
    const issuer = "https://vault.example.test";
    const completed = [];
    const errors = t.mock.method(console, "error", () => {});
    let starts = 0;
    let stops = 0;
    const initialize = storage.initialize;
    storage.initialize = async () => { starts++; await initialize(); };
    storage.shutdown = async () => { stops++; };
    const base = await listen(t, adapter, {
      storage,
      maxUploadSize: 1024 * 1024,
      logger: { info() {}, error: console.error },
      authorize: createCapabilityAuthorize(() => secret, { issuer }),
      issueViewLink: createViewLinkIssuer({ keyId: "test", issuer, secret, expirySeconds: 120 }),
      validatePayload: createMp4Sniffer(storage),
      onUploadComplete: (_req, { artifactId }) => completed.push(artifactId),
    });
    t.after(async () => {
      await rm(workspaceDir, { recursive: true, force: true });
      assert.equal(starts, 1);
      assert.equal(stops, 1);
    });
    assert.equal(await (await fetch(base + "/health")).text(), "ok");
    assert.equal((await fetch(base + "/mxvault-other/capabilities")).status, 404);
    const paths = ["/mxvault", "/pulsevault"];
    const [current, legacy] = await Promise.all(paths.map(async (prefix) => {
      const res = await fetch(base + prefix + "/capabilities", { redirect: "error" });
      assert.equal(res.status, 200);
      return res.json();
    }));
    assert.deepEqual(current, legacy);

    const body = makeMp4(150_000);
    const ids = await Promise.all(paths.map(async (prefix, index) => {
      const other = paths[1 - index];
      const artifactId = randomUUID();
      const token = issueCapabilityToken(artifactId, secret, { keyId: "test", issuer });
      const headers = { Authorization: "Bearer " + token };
      const created = await tusCreate(base, prefix, {
        artifactId, filename: "clip.mp4", size: body.length, headers,
      });
      assert.equal(created.status, 201);
      assert.equal(created.redirected, false);
      const location = created.headers.get("location");
      assert.ok(location.startsWith(prefix + "/upload/"));
      const resumed = base + other + location.slice(prefix.length);
      const middle = 76_543;
      assert.equal((await tusPatch(base + location, 0, body.subarray(0, middle), headers)).status, 204);
      const unauthorized = await fetch(resumed, { method: "HEAD", headers: { "Tus-Resumable": "1.0.0" } });
      assert.equal(unauthorized.status, 401);
      assert.equal(unauthorized.headers.get("upload-offset"), null);
      const head = await fetch(resumed, {
        method: "HEAD", headers: { ...headers, "Tus-Resumable": "1.0.0" },
      });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("upload-offset"), String(middle));
      assert.equal(head.headers.get("upload-length"), String(body.length));
      assert.equal(head.headers.get("cache-control"), "no-store");
      assert.equal((await tusPatch(resumed, middle, body.subarray(middle), headers)).status, 204);
      const artifact = "/artifacts/" + artifactId;
      assert.equal((await fetch(base + other + artifact)).status, 401);
      const link = await fetch(base + prefix + artifact + "/view-link", { method: "POST", headers });
      assert.equal(link.status, 200);
      const view = (await link.json()).token;
      const downloaded = await fetch(base + other + artifact + "?token=" + encodeURIComponent(view));
      assert.equal(downloaded.status, 200);
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), body);
      return artifactId;
    }));
    assert.deepEqual(completed.sort(), ids.sort());
    // Node's Hono adapter can report a late double write even when the client
    // successfully receives the first response, notably for a TUS HEAD.
    assert.deepEqual(errors.mock.calls.map((call) => call.arguments), []);
  });
}

test("an explicit MXVault prefix is isolated and the PulseVault default stays compatible", async (t) => {
  assert.equal(legacyPlugin, pulseVault);
  const workspaceDir = await mkdtemp(join(tmpdir(), "mxvault-prefix-"));
  const storage = createLocalStorage({ workspaceDir });
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await rm(workspaceDir, { recursive: true, force: true });
  });
  await app.register(mxVault, { storage, prefix: "/tenant", maxUploadSize: 1024 });
  for (const path of ["/mxvault", "/pulsevault"]) {
    assert.equal((await app.inject(path + "/capabilities")).statusCode, 404);
  }
  assert.equal((await app.inject("/tenant/capabilities")).statusCode, 200);
  assert.throws(() => createMXVaultCore({ storage, stripBasePath: false, maxUploadSize: 1024 }), /basePath/);
});

test("validation and completion replay use the same records through either mount", async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "mxvault-replay-"));
  const storage = createLocalStorage({ workspaceDir });
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await rm(workspaceDir, { recursive: true, force: true });
  });
  const attempts = [];
  await app.register(mxVault, {
    storage, maxUploadSize: 2048, replayCompletions: false,
    validatePayload: createMp4Sniffer(storage),
    onUploadComplete: (_request, { artifactId, replay }) => {
      attempts.push({ artifactId, replay });
      if (!replay) throw new Error("simulated host interruption");
    },
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const send = async (artifactId, bytes) => {
    const reservation = await tusCreate(origin, "/pulsevault", {
      artifactId, filename: "test.mp4", size: bytes.length,
    });
    const url = reservation.headers.get("location").replace("/pulsevault/", "/mxvault/");
    return tusPatch(origin + url, 0, bytes);
  };
  const invalid = randomUUID();
  assert.equal((await send(invalid, Buffer.alloc(512))).status, 422);
  assert.equal((await fetch(origin + "/pulsevault/artifacts/" + invalid)).status, 404);
  assert.deepEqual(attempts, []);

  const id = randomUUID();
  assert.equal((await send(id, makeMp4(512))).status, 500);
  const status = async (prefix) => (await fetch(origin + prefix + "/artifacts/" + id + "/status")).json();
  assert.equal((await status("/pulsevault")).acknowledged, false);
  assert.deepEqual(await app.mxVaultCore.replayCompletions(), [id]);
  assert.equal((await status("/mxvault")).acknowledged, true);
  assert.deepEqual(await app.mxVaultCore.replayCompletions(), []);
  assert.deepEqual(attempts, [{ artifactId: id, replay: false }, { artifactId: id, replay: true }]);
});
