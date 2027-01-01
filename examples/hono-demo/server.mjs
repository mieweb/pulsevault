// From the repository root run npm run build, then node examples/hono-demo/server.mjs.
// Loopback demo only. Storage and credentials last for this process.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  createCapabilityAuthorize,
  createLocalStorage,
  createMp4Sniffer,
  createMXVaultCore,
  createViewLinkIssuer,
  issueCapabilityToken,
} from "@mieweb/mxvault/core";
import { mxVaultHono } from "@mieweb/mxvault/hono";

const workspaceDir = await mkdtemp(join(tmpdir(), "mxvault-hono-"));
const storage = createLocalStorage({ workspaceDir });
await storage.initialize();
const issuer = "local-hono-demo";
const keyId = "demo";
const secret = randomBytes(32).toString("base64url");
const validateMp4 = createMp4Sniffer(storage);
const core = createMXVaultCore({
  storage,
  maxUploadSize: 10 * 1024 * 1024,
  singleFileMp4: true,
  allowedExtensions: { video: [".mp4"] },
  validatePayload: (request, ctx) => {
    if (ctx.kind === "video") return validateMp4(request, ctx);
  },
  authorize: createCapabilityAuthorize((id) => id === keyId ? secret : null, { issuer }),
  issueViewLink: createViewLinkIssuer({ issuer, keyId, secret, expirySeconds: 600 }),
});

const app = new Hono();
// Keep the upload stream unread. Normal Hono routes still receive other requests.
app.use("*", mxVaultHono(core));
app.get("/", (c) => c.text("MXVault is running. See /mxvault/capabilities or /pulsevault/capabilities."));
app.post("/reserve", (c) => {
  // This example accepts local command-line requests. A production host
  // would authenticate its account and apply quotas before issuing the token.
  if (c.req.header("origin")) return c.body(null, 403);
  const artifactId = randomUUID();
  const token = issueCapabilityToken(artifactId, secret, { keyId, issuer, expirySeconds: 600 });
  c.header("Cache-Control", "no-store");
  return c.json({ artifactId, token }, 201);
});

const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: Number(process.env.PORT ?? 3000) },
  ({ port }) => console.log(`MXVault Hono demo at http://127.0.0.1:${port}`));
const stop = () => server.close(async () => {
  await core.shutdown();
  await rm(workspaceDir, { recursive: true, force: true });
});
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
