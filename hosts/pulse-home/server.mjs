import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Fastify from "fastify";
import fastifyRateLimit from "@fastify/rate-limit";
import pulseVault, {
  buildUploadLink, createCapabilityAuthorize, createChecksumValidator, createLocalStorage,
  createMp4Sniffer, createViewLinkIssuer, issueCapabilityToken, issueViewToken, uploadIdOf, verifyViewToken,
} from "@mieweb/pulsevault";
import { PROTOCOL_VERSION, outdatedClientRejection, readPublishedTitleCard } from "@mieweb/pulsevault/core";
import { registerPreviews } from "./previews.mjs";
import { DAY, httpError, OWNER_CLOCK_TOLERANCE_SECONDS, PULSE_BYTES, PublishQuota } from "./quota.mjs";

const home = path.dirname(fileURLToPath(import.meta.url));
const now = () => Math.floor(Date.now() / 1000);

function positive(value, fallback) {
  const parsed = Number(value || fallback);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error("Capacity and lifetime settings must be positive integers.");
  return parsed;
}

function declaredBytes(headers) {
  const length = headers["upload-length"];
  if (headers["upload-defer-length"] !== undefined || typeof length !== "string" || !/^\d+$/.test(length)) {
    throw httpError(400, "A fixed Upload-Length is required.");
  }
  const size = Number(length);
  if (!Number.isSafeInteger(size) || size > PULSE_BYTES) throw httpError(413, "The maximum size of one Pulse is 10 MiB.");
  if (size === 0) throw httpError(400, "An artifact must contain data.");
  return size;
}

async function storageInventory(local) {
  const inventory = new Map();
  for await (const { artifactId: id, relatedTo, kind, ready } of local.listArtifacts()) {
    let bytes;
    let received;
    if (ready) {
      // Finished files can predate the ledger and have no TUS record. Missing
      // bytes or sidecars mean a previous removal may have stopped midway.
      const file = await local.resolve(id);
      if (!file) continue;
      bytes = (await stat(path.join(file.root, file.filename))).size;
    } else {
      const meta = await local.describeArtifact(id);
      if (!meta) continue;
      try {
        const upload = await local.datastore.getUpload(uploadIdOf(meta));
        // Reserve the entire transfer, including any legacy deferred length.
        bytes = Math.max(upload.offset, upload.size ?? PULSE_BYTES);
        received = upload.offset;
      } catch (error) {
        if (![404, 410].includes(error.status_code ?? error.statusCode)) throw error;
        // Missing TUS metadata alone is not proof that the upload is empty.
        // Preserve partial data for normal reclaim/retention and count its bytes.
        const file = await local.getLocalPath(id);
        if (!file) continue;
        try {
          bytes = (await stat(file)).size;
        } catch (readError) {
          if (readError.code !== "ENOENT") throw readError;
          bytes = 0;
        }
        if (!bytes) {
          await local.remove(id);
          continue;
        }
        received = bytes;
      }
    }
    inventory.set(id, { anchor: relatedTo ?? id, kind, bytes, ready, received });
  }
  return inventory;
}

function diskFreeBytes(dir) {
  const fs = statfsSync(dir);
  return fs.bavail * fs.bsize;
}

export async function buildServer(env = process.env, availableBytes = diskFreeBytes) {
  const issuer = new URL(env.PULSEVAULT_ISSUER).origin;
  if (env.PULSEVAULT_ISSUER !== issuer) throw new Error("PULSEVAULT_ISSUER must be the complete public origin with no path.");
  const secret = env.PULSEVAULT_SECRET;
  if (!secret) throw new Error("PULSEVAULT_SECRET is required.");
  const keyId = env.PULSEVAULT_KEY_ID || "demo-1";
  const lookupSecret = (id) => id === keyId ? secret : null;
  const dataDir = env.PULSEVAULT_DATA_DIR || path.join(home, "data");
  if (!path.isAbsolute(dataDir)) throw new Error("PULSEVAULT_DATA_DIR must be an absolute path.");
  const viewTTL = positive(env.VIEW_LINK_TTL_SECONDS, 30 * DAY);
  const ownerTTL = positive(env.PULSEVAULT_OWNER_TTL_SECONDS, 3600);
  const videoReplies = env.PULSEVAULT_VIDEO_REPLIES === "true";
  const trustedProxy = env.PULSEVAULT_TRUSTED_PROXY;
  if (trustedProxy && !isIP(trustedProxy)) throw new Error("PULSEVAULT_TRUSTED_PROXY must be the immediate proxy's IP address.");
  const app = Fastify({ logger: false, trustProxy: trustedProxy || false, bodyLimit: 16 * 1024 });
  const requestState = new AsyncLocalStorage();
  const baseUrl = issuer + "/pulsevault";
  await mkdir(dataDir, { recursive: true });
  const quota = new PublishQuota(path.join(dataDir, ".publish-quota.sqlite"), {
    storageBytes: positive(env.PULSEVAULT_MAX_STORED_BYTES, 8 * 1024 ** 3),
    minFreeBytes: positive(env.PULSEVAULT_MIN_FREE_BYTES, 256 * 1024 ** 2),
  });
  const local = createLocalStorage({ workspaceDir: dataDir });

  function clientKey(request) {
    let ip = request.ip;
    if (!isIP(ip)) ip = request.raw.socket.remoteAddress;
    if (!isIP(ip)) throw httpError(400, "A client address is required.");
    if (isIP(ip) === 6) {
      ip = new URL("http://[" + ip + "]").hostname.slice(1, -1);
      // Node can report an IPv4 client as an IPv4-mapped IPv6 address.
      const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/i.exec(ip);
      if (mapped) {
        const high = parseInt(mapped[1], 16);
        const low = parseInt(mapped[2], 16);
        ip = [high >> 8, high & 255, low >> 8, low & 255].join(".");
      }
    }
    return createHmac("sha256", secret).update("pulse-home/quota/" + ip).digest("hex");
  }

  app.addHook("onRequest", (request, reply, done) => {
    reply.raw.setHeader("Protocol-Version", String(PROTOCOL_VERSION));
    reply.raw.setHeader("Cache-Control", "private, no-store");
    reply.raw.setHeader("Referrer-Policy", "no-referrer");
    reply.raw.setHeader("X-Content-Type-Options", "nosniff");
    const pagePolicy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
    const mediaPolicy = "default-src 'none'; media-src 'self'; img-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
    reply.raw.setHeader("Content-Security-Policy", request.routeOptions.url === "/" ? pagePolicy : mediaPolicy);
    requestState.run({ client: clientKey(request), headers: request.headers, response: reply.raw }, done);
  });
  // Separate buckets per host route. Neither video range reads nor TUS chunks
  // consume the budget for opening a thread or preparing an upload.
  await app.register(fastifyRateLimit, { global: false, timeWindow: "1 minute", keyGenerator: clientKey });
  app.get("/", { config: { rateLimit: { max: 60 } } }, async (_request, reply) => reply.type("text/html").send(await readFile(path.join(home, "index.html"))));
  app.get("/publish.js", { config: { rateLimit: { max: 60 } } }, async (_request, reply) => reply.type("application/javascript").send(await readFile(path.join(home, "publish.js"))));
  // The limiter appends an onRequest hook. Run the version check immediately
  // after it so rejected clients count too, before Fastify parses their body.
  async function checkClient(request, reply) {
    const rejection = outdatedClientRejection(request.raw);
    if (rejection) return reply.code(426).send(rejection);
  }

  function reserve(request, reply, replyTo) {
    const artifactId = randomUUID();
    const token = issueCapabilityToken(artifactId, secret, {
      keyId, issuer, expirySeconds: ownerTTL, context: { anonymous: true },
    });
    const { exp: expiresAt } = JSON.parse(Buffer.from(token.split(".", 1)[0], "base64url").toString("utf8"));
    try {
      quota.issue({ id: artifactId, client: clientKey(request), now: now(), expires: expiresAt, replyTo });
    } catch (error) {
      if (error.retryAfter) reply.header("Retry-After", error.retryAfter);
      throw error;
    }
    const upload = buildUploadLink({ form: "https", server: baseUrl, artifactId, token });
    return reply.code(201).send({ server: baseUrl, artifactId, token, expiresAt, upload, replyTo });
  }
  app.post("/pulsevault/reservations", { preParsing: checkClient, config: { rateLimit: { max: 30 } } }, async (request, reply) => reserve(request, reply));

  registerPreviews(app, { local, quota, baseUrl, now });

  if (videoReplies) {
    const thread = "/pulsevault/artifacts/:id/replies";
    async function viewer(request) {
      const { id } = request.params;
      const bearer = /^Bearer ([\w.-]{1,4096})$/i.exec(request.headers.authorization ?? "");
      const view = bearer && verifyViewToken(bearer[1], lookupSecret, { issuer, clockToleranceSeconds: 0 });
      if (!view || view.artifactId !== id || view.exp <= now()) throw httpError(403, "A valid video link is required.");
      if (await local.getKind(id) !== "video" || !(await local.resolve(id))) throw httpError(404, "Video unavailable.");
      return view;
    }
    app.post(thread, { preParsing: checkClient, config: { rateLimit: { max: 30 } } }, async (request, reply) => {
      const { artifactId } = await viewer(request);
      const atMs = request.body?.atMs;
      if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > 2147483647 || Object.keys(request.body).length !== 1) {
        throw httpError(400, "Supply the original playhead in milliseconds.");
      }
      return reserve(request, reply, { artifactId, atMs });
    });
    app.get(thread, { preParsing: checkClient, config: { rateLimit: { max: 60 } } }, async (request) => {
      const view = await viewer(request);
      const cursor = request.query.before;
      const before = cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(cursor);
      if (cursor !== undefined && (typeof cursor !== "string" || !/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(before))) {
        throw httpError(400, "Invalid reply cursor.");
      }
      const rows = quota.replies(view.artifactId, before, now());
      const replies = [];
      for (const { artifactId, atMs, expires } of rows.slice(0, 50)) {
        // The issuer stamps the current whole second. Leave one second for a clock tick.
        const expirySeconds = Math.min(expires, view.exp) - now() - 1;
        if (expirySeconds > 0) {
          const token = issueViewToken(artifactId, secret, { keyId, issuer, expirySeconds });
          replies.push({ artifactId, atMs, token });
        }
      }
      return { replies, ...(rows.length > 50 && { nextBefore: rows[49].sequence }) };
    });
  }

  const prune = () => quota.prune(now(), Math.max(ownerTTL, viewTTL));
  try {
    quota.reconcile(await storageInventory(local), now());
    prune();
  } catch (error) {
    quota.close();
    throw error;
  }
  const cleanup = setInterval(prune, 15 * 60 * 1000);
  cleanup.unref();

  const storage = {
    ...local,
    async reserveUpload(params) {
      const req = requestState.getStore();
      const bytes = declaredBytes(req.headers);
      const anchor = params.relatedTo || params.artifactId;
      // Existing files, including files from an older host, retain their original binding.
      if (await local.describeArtifact(params.artifactId)) throw httpError(409, "This artifact already exists.");
      try {
        // Sample immediately before admission. No completed write can advance
        // its offset between the disk snapshot and the synchronous quota check.
        quota.admit({ id: params.artifactId, anchor, kind: params.kind, bytes,
          client: req.client, now: now(), freeBytes: availableBytes(dataDir) });
      } catch (error) {
        if (error.retryAfter) req.response.setHeader("Retry-After", error.retryAfter);
        throw error;
      }
      try {
        const uploadId = await local.reserveUpload(params);
        req.artifactId = params.artifactId;
        return uploadId;
      } catch (error) {
        quota.release(params.artifactId, now());
        throw error;
      }
    },
    async markReady(id) {
      await local.markReady(id);
      quota.ready(id);
    },
    async remove(id) {
      const removed = await local.remove(id);
      if (removed) quota.release(id, now());
      return removed;
    },
  };
  const create = local.datastore.create.bind(local.datastore);
  local.datastore.create = async (file) => {
    const id = requestState.getStore().artifactId;
    try {
      const result = await create(file);
      quota.confirm(id);
      return result;
    } catch (error) {
      await storage.remove(id);
      throw error;
    }
  };

  const write = local.datastore.write.bind(local.datastore);
  local.datastore.write = async (stream, uploadId, offset) => {
    const id = requestState.getStore().artifactId;
    let received;
    try {
      received = await write(stream, uploadId, offset);
    } catch (error) {
      // A cancelled chunk can still leave resumable bytes on disk.
      const upload = await local.datastore.getUpload(uploadId).catch(() => null);
      if (upload) quota.progress(id, upload.offset);
      throw error;
    }
    quota.progress(id, received);
    return received;
  };

  const authz = createCapabilityAuthorize(lookupSecret, { issuer, clockToleranceSeconds: OWNER_CLOCK_TOLERANCE_SECONDS });
  const issueLink = createViewLinkIssuer({ keyId, secret, issuer, expirySeconds: viewTTL });
  const validateVideo = createChecksumValidator(createMp4Sniffer(local));
  await app.register(pulseVault, {
    prefix: "/pulsevault",
    storage,
    anonymousReservations: true,
    videoReplies,
    singleFileMp4: true,
    maxUploadSize: PULSE_BYTES,
    allowedExtensions: { video: [".mp4"], project: [".pulse"], captions: [".vtt"], thumbnail: [".jpg", ".jpeg", ".png"] },
    cache: { cacheControl: false },
    retention: { abandonedAfterSeconds: DAY },
    authorize: async (request, ctx) => {
      const verified = await authz(request, ctx);
      if (ctx.phase === "patch") requestState.getStore().artifactId = ctx.artifactId;
      if (ctx.phase === "create") {
        // The previous host issued account-scoped links under the same key and issuer.
        // Those links still work for their original artifact family until they expire.
        const anchor = ctx.relatedTo ?? ctx.artifactId;
        if (verified?.context?.anonymous === true && !quota.reserved(anchor)) {
          throw httpError(403, "This upload reservation is unavailable.");
        }
        declaredBytes(request.headers);
      }
      return verified;
    },
    validatePayload: async (request, ctx) => {
      if (ctx.kind === "video") await validateVideo(request, ctx);
    },
    async issueViewLink(request, ctx) {
      const link = await issueLink(request, ctx);
      // Already accepted replies can finish during a disabled interval. Keep their
      // association for re-enabling, with both public thread routes still closed.
      if (link && ctx.kind === "video") {
        quota.publishReply(ctx.artifactId, link.expiresAt);
        // Only anonymous publications with an explicit title card opt into a public image.
        // A former account upload or an ordinary auto-generated poster stays private.
        const video = await local.describeArtifact(ctx.artifactId);
        if (video?.context?.anonymous === true && await readPublishedTitleCard(local, video)) {
          link.preview = quota.issuePreview(ctx.artifactId, video.generation, link.expiresAt);
        }
      }
      return link;
    },
  });

  // Existing signed WebVTT links from the former dashboard also resolve to the same stored bytes.
  app.get("/captions/:id", async (request, reply) => {
    const { id } = request.params;
    if (await local.getKind(id) !== "captions") return reply.code(404).send();
    reply.hijack();
    await app.pulseVaultCore.handleArtifactGet(request.raw, reply.raw, id, request.query.token);
  });
  app.addHook("onClose", () => { clearInterval(cleanup); quota.close(); });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const app = await buildServer();
  await app.listen({ port: Number(process.env.PORT || 3000), host: process.env.HOST || "127.0.0.1" });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { void app.close(); });
}
