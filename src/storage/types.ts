import type { DataStore } from '@tus/server';
import type { WebReadyResult } from '../lib/web-ready.js';

/**
 * How the GET route should serve a resolved artifact. Stream means
 * `@fastify/send` reads directly from a local path; Redirect issues an HTTP
 * 3xx to a URL the adapter produced (e.g. a pre-signed object storage URL).
 */
export type PulseVaultResolution =
  | {
      kind: 'stream';
      /** Root directory `@fastify/send` should jail to. */
      root: string;
      /** Filename relative to `root`. */
      filename: string;
      /**
       * Explicit `Content-Type` to set on the response. When present the GET
       * route overrides whatever `@fastify/send` infers from the extension.
       * Populated by adapters for non-standard extensions (e.g. `.pulse`).
       */
      contentType?: string;
    }
  | {
      kind: 'redirect';
      url: string;
      /** Defaults to 302. */
      statusCode?: number;
    };

/** Every artifact kind the server understands. Single source of truth for the union, the
 * `/capabilities` `kinds` list, and `parseUploadKind`. Add a new kind here and every switch that
 * routes on kind stays in lockstep. */
export const UPLOAD_KINDS = ['video', 'project', 'captions', 'thumbnail'] as const;

export type UploadKind = (typeof UPLOAD_KINDS)[number];

/** Retain the negotiated publication format with the reservation for completion and replay. */
export const PUBLISHED_MP4_FORMAT = 'mp4-v1';

/**
 * Coerce a raw metadata/sidecar `kind` string to a known `UploadKind`, defaulting to `"video"`
 * (so pre-`kind` clients and older sidecars keep working). Use this everywhere a kind is parsed —
 * do NOT hand-write per-kind ternaries, which drift out of sync when a kind is added.
 */
export function parseUploadKind(raw: string | null | undefined): UploadKind {
  const lower = (raw ?? '').trim().toLowerCase();
  return (UPLOAD_KINDS as readonly string[]).includes(lower) ? (lower as UploadKind) : 'video';
}

export type ReserveUploadParams = {
  /** UUID from `Upload-Metadata.artifactId` (or the `videoid`/`projectid` legacy aliases). */
  artifactId: string;
  /** Raw filename from `Upload-Metadata.filename`. */
  filename: string;
  /** Lowercase extension including the leading dot, validated upstream. */
  ext: string;
  /** Artifact kind derived from `Upload-Metadata.kind`. Defaults to `"video"`. */
  kind: UploadKind;
  /**
   * Optional UUID of another artifact this one belongs to, from
   * `Upload-Metadata.relatedTo`. Lets a single capability token scoped to one
   * "session" artifact (e.g. a video) authorize related artifacts uploaded in
   * the same session (the video's captions, beat manifest and thumbnail)
   * without minting a token per artifact.
   * The storage layer itself only stores and returns this value — it does not
   * validate that the referenced artifact exists or was created by the same
   * caller. The actual authorization check lives in `createCapabilityAuthorize`
   * (`lib/capability-token.ts`), which treats a request's `relatedTo` as
   * authorized whenever it matches the presented token's own signed
   * `artifactId` claim. That's safe only because a token can't be forged or
   * guessed (HMAC-signed) — do not read this field as "unauthenticated
   * metadata with no security relevance."
   */
  relatedTo?: string;
  /**
   * Optional client-supplied integrity digest from `Upload-Metadata.checksum`
   * (`<algorithm>:<hex>`), persisted so `createChecksumValidator` can read it
   * at completion time even when completion happens on a different request
   * than creation (chunked uploads, or even a single-PATCH upload sent as
   * two separate HTTP requests).
   */
  checksum?: string;
  /**
   * Optional human-facing display name for the artifact, from
   * `Upload-Metadata.name` (e.g. the draft/project title the user typed on the
   * capture device). Free-form UTF-8, trimmed and length-capped upstream;
   * persisted verbatim so a consumer can label the artifact without inventing a
   * title from the opaque `artifactId`. Never used to build a filesystem path
   * or object key — it's display metadata with no routing or security role, so
   * consumers MUST escape it for their own output context (HTML, shell, etc.).
   */
  name?: string;
  /**
   * Optional version of the app that uploaded the artifact, from
   * `Upload-Metadata.appVersion` (e.g. `2.1.0 (45)`), trimmed and capped upstream. Persisted so
   * an operator can tell which app build produced a file. Display metadata only, like `name`.
   */
  appVersion?: string;
  /** Authoritative publication bytes this server agreed to preserve. */
  pulseFormat?: typeof PUBLISHED_MP4_FORMAT;
  /**
   * Opaque host data the capability token carried (`issueCapabilityToken`'s `context`: an owner,
   * a destination), as the `authorize` hook returned it for this create. Persisted verbatim so
   * every later hook, status read and completion replay gets it back without a host lookup.
   * JSON only; never interpreted by PulseVault.
   */
  context?: unknown;
};

/** Everything an adapter knows about one artifact, from `describeArtifact`. */
export type PulseVaultArtifactMeta = {
  artifactId: string;
  kind: UploadKind;
  /**
   * Lowercase extension of the stored file, including the leading dot: the uploaded file's,
   * until a web-ready conversion turned another container into an MP4 (then `.mp4`).
   */
  ext: string;
  /**
   * The uploaded file's extension — `filename`'s, and the one tus's record of the upload is kept
   * under — when a conversion stored the artifact under a different `ext`; absent otherwise. Use
   * `uploadIdOf` to name the tus upload.
   */
  sourceExt?: string;
  /** Original filename from `Upload-Metadata.filename`. */
  filename: string;
  relatedTo?: string;
  checksum?: string;
  name?: string;
  appVersion?: string;
  /** Authoritative publication bytes this server agreed to preserve. */
  pulseFormat?: typeof PUBLISHED_MP4_FORMAT;
  /** See `ReserveUploadParams.context`. */
  context?: unknown;
  /** `true` once the upload finished and is served. */
  ready: boolean;
  /**
   * Whether the host's `onUploadComplete` has returned for this artifact: `false` from reserve,
   * `true` once the core recorded the hook's return. A completion the host never recorded (a
   * throw, a restart) is replayed from this flag. A sidecar written before the flag existed reads
   * as `true` when finished (an upgrade replays nothing) and `false` while still uploading (its
   * completion is still to come).
   */
  acknowledged: boolean;
  /**
   * Whether the web-ready conversion has finished for this artifact: `false` from reserve, `true`
   * once the core recorded it. Only meaningful for a video on a server with `webReady`; the core
   * derives the `processing` status from it. Legacy sidecars read as `true` when finished.
   */
  converted: boolean;
  /** What the web-ready conversion did (`none`, `remuxed`, …, or `skipped` and why), once it ran. */
  webReady?: WebReadyResult;
  /** Whatever the host recorded with `recordOutcome` (where the upload went, why it was kept). */
  outcome?: unknown;
  /**
   * A token for this reservation of the artifactId, new at every `reserveUpload`, so work that
   * began on one upload can tell the id was removed and reserved again meanwhile (the
   * `generation` patch condition). Required for `webReady` conversions: an adapter that offers
   * `getLocalPath` but keeps no generation has its videos recorded `skipped`, never converted,
   * since a queued conversion couldn't tell its upload from a later one of the same id. (The
   * local adapter keeps one, and gives one at `markReady` to an upload reserved before it did.)
   */
  generation?: string;
  /** Same meaning as `PulseVaultArtifactRecord.updatedAt`. */
  updatedAt: number;
  /**
   * When the upload finished (ms since the epoch), recorded by `markReady` and never changed
   * after — a stable order for "the newest related file", which `updatedAt` isn't (a later
   * acknowledgement or outcome moves it). Absent on sidecars written before it was recorded.
   */
  readyAt?: number;
  /**
   * `true` for an artifact PulseVault made itself (`storeArtifact`: a poster frame), not one a
   * client uploaded. A client's own thumbnail always wins over one of these.
   */
  generated?: boolean;
  /** Video reservation from which a generated poster was derived. */
  relatedGeneration?: string;
};

/** A published MP4 can use a poster derived from its own bytes, even if a previous upload used the same artifact ID. */
export function isPublishedPoster(video: PulseVaultArtifactMeta, poster: PulseVaultArtifactMeta | null): boolean {
  return poster?.generated === true && poster.kind === 'thumbnail' && poster.relatedTo === video.artifactId &&
    video.generation !== undefined && poster.relatedGeneration === video.generation;
}

/**
 * tus's id for an artifact's upload (`<kind>/<artifactId><ext>`), under the extension it was
 * uploaded with — which a conversion to another container doesn't change.
 */
export function uploadIdOf(meta: Pick<PulseVaultArtifactMeta, 'kind' | 'artifactId' | 'ext' | 'sourceExt'>): string {
  return `${meta.kind}/${meta.artifactId}${meta.sourceExt ?? meta.ext}`;
}

/** The fields `patchArtifact` may change. Each is optional; absent means unchanged. */
export type PulseVaultArtifactPatch = {
  acknowledged?: boolean;
  converted?: boolean;
  /** What the web-ready conversion did. */
  webReady?: WebReadyResult;
  /**
   * The stored file's new extension, after a web-ready conversion wrote the artifact's bytes
   * under it (`<kind>/<artifactId><ext>`): from then on the artifact is served from that file.
   * Only adapters that store files on local disk support it; others throw.
   */
  ext?: string;
  /**
   * Apply the patch only while `converted` is still false, so a conversion's record never
   * replaces one another pass already made (two instances converting the same artifact).
   */
  unlessConverted?: boolean;
  /**
   * Apply the patch only to this reservation of the artifactId (`PulseVaultArtifactMeta
   * .generation`; `null` for one without a generation), not to an upload that reserved the same
   * id after it was removed.
   */
  generation?: string | null;
  /**
   * A file to install as the artifact's stored bytes, under the same lock as the rest of the
   * patch: renamed onto `<kind>/<artifactId><ext>` (with `ext` the new one when it changes),
   * after which a previous stored file under another extension is deleted. Must be in the
   * artifact's kind directory. Only adapters that store files on local disk support it.
   */
  file?: string;
  /** `null` clears a recorded outcome. */
  outcome?: unknown;
};

/** One artifact as `listArtifacts` reports it. */
export type PulseVaultArtifactRecord = {
  artifactId: string;
  kind: UploadKind;
  /** The artifact this one belongs to, if it declared one (`Upload-Metadata.relatedTo`). */
  relatedTo?: string;
  /** `false` while its upload is in flight; `true` once it's finished and served. */
  ready: boolean;
  /**
   * In ms since the epoch: when it finished once `ready` is true; while it isn't, when its upload
   * last received bytes, or at least when it started (an adapter that can't tell).
   */
  updatedAt: number;
};

/**
 * Storage backend contract. Keep the surface small: one write hook, one read
 * hook, plus optional one-time init. Adapters own their own configuration.
 */
export interface PulseVaultStorage {
  /** TUS datastore used for resumable uploads. */
  readonly datastore: DataStore;

  /** Clean up a raw object when datastore.remove cannot delete finalized uploads. */
  removeUpload?(key: string): Promise<void>;

  /** One-time setup. Called once during plugin boot. */
  initialize?(): Promise<void>;

  /**
   * One-time teardown. Called from Fastify's `onClose` hook so adapters can
   * flush state, close connections, etc. The local adapter has nothing to
   * release, so it omits this method.
   */
  shutdown?(): Promise<void>;

  /**
   * Called by TUS's `namingFunction` after core validation. Returns the file
   * id (the string the datastore will use as its key/path). Adapters may also
   * perform per-upload bookkeeping here (e.g. creating local mount dirs).
   */
  reserveUpload(params: ReserveUploadParams): Promise<string>;

  /**
   * Called by the GET route. Returns how to serve the artifact, or `null` if
   * the artifactId is unknown *or* the upload is still in progress — adapters
   * that implement `markReady` should only return non-null once the bytes
   * have been promoted to "ready."
   */
  resolve(artifactId: string): Promise<PulseVaultResolution | null>;

  /**
   * Mark an upload as fully written and safe to serve. Called by the plugin
   * after the final byte lands and any `validatePayload` + `onUploadComplete`
   * hooks succeed. Adapters that do not distinguish uploading from ready
   * (e.g. S3 multipart, which only materializes on CompleteMultipartUpload)
   * may omit this method — `resolve` will be trusted to only return finished
   * uploads in that case.
   */
  markReady?(artifactId: string): Promise<void>;

  /**
   * Delete all storage associated with an artifactId, in flight or finished.
   * Returns `true` if something was removed, `false` if the artifactId was
   * already absent. Called from the `DELETE /artifacts/:artifactId` route, for a
   * TUS `DELETE` of the artifact's upload (under tus's per-upload lock), and from
   * the plugin's cleanup path when `validatePayload` rejects a completed upload.
   */
  remove?(artifactId: string): Promise<boolean>;

  /**
   * Return the artifact kind for a known artifactId, or `null` if the
   * artifactId is not found. Used by the generic artifact route to resolve
   * which kind to serve without it being encoded in the URL.
   */
  getKind?(artifactId: string): Promise<UploadKind | null>;

  /**
   * Return the `relatedTo` artifact id stored at `reserveUpload` time, or
   * `null` if the artifactId is unknown or has no relation recorded. Used by
   * `createCapabilityAuthorize` to authorize an artifact against a token
   * scoped to the session it belongs to, not just its own id.
   */
  getRelatedTo?(artifactId: string): Promise<string | null>;

  /**
   * Return the `checksum` metadata stored at `reserveUpload` time, or `null`
   * if the artifactId is unknown or no checksum was supplied. Used by
   * `createChecksumValidator`/`createS3ChecksumValidator` at completion time.
   */
  getChecksum?(artifactId: string): Promise<string | null>;

  /**
   * Return the `name` display metadata stored at `reserveUpload` time, or
   * `null` if the artifactId is unknown or no name was supplied. Convenience
   * for consumers that read through the adapter API rather than the on-disk
   * sidecar directly.
   */
  getName?(artifactId: string): Promise<string | null>;

  /**
   * Every artifact the adapter holds, for the retention sweep (`sweepAbandonedUploads`).
   * Optional — `retention` needs it. An adapter may skip records whose metadata changed at or
   * after `changedBefore` (ms since epoch): the sweep never removes those.
   */
  listArtifacts?(opts?: { changedBefore?: number }): AsyncIterable<PulseVaultArtifactRecord>;

  /**
   * Everything stored about one artifact, or `null` if the artifactId is unknown. Optional —
   * the richer hook context, `getStatus`, `getPulse`, reclaiming idle uploads and replaying
   * completions all need it (both built-in adapters have it).
   */
  describeArtifact?(artifactId: string): Promise<PulseVaultArtifactMeta | null>;

  /**
   * Change the bookkeeping of one artifact (`acknowledged`, `converted`, `webReady`, `ext`,
   * `outcome`, or its stored `file`). Resolves `false`, changing nothing, when the artifactId is
   * unknown or a condition (`unlessConverted`, `generation`) doesn't hold. Optional —
   * completion replay, background web-ready and `recordOutcome` need it.
   */
  patchArtifact?(artifactId: string, patch: PulseVaultArtifactPatch): Promise<boolean>;

  /**
   * The artifacts that declared `relatedTo` this one (a pulse's captions, beat manifest and
   * thumbnail), in flight or finished. Optional — `getPulse` and the poster route need it. Built
   * from an index the adapter keeps at reserve time, so it never scans every artifact.
   */
  listRelated?(artifactId: string): AsyncIterable<PulseVaultArtifactRecord>;

  /**
   * Store a finished artifact PulseVault made itself, not one a client uploaded: a poster frame
   * for a video that arrived without a thumbnail. Ready at once, listed under `relatedTo`, and
   * already acknowledged, so no host hook runs for it, and marked `generated`. Resolves `false`,
   * storing nothing, when `relatedTo` is no longer the ready artifact of `relatedGeneration`
   * (deleted, or its id reserved again while the bytes were made). Optional — without it no
   * poster is made.
   */
  storeArtifact?(params: StoreArtifactParams): Promise<boolean>;
}

/** What `storeArtifact` stores. */
export type StoreArtifactParams = {
  /** A new UUID: never an id a client could have reserved. */
  artifactId: string;
  kind: UploadKind;
  /** Lowercase extension of the bytes, with the leading dot (e.g. `".jpg"`). */
  ext: string;
  filename: string;
  /** The artifact this one belongs to. */
  relatedTo: string;
  /**
   * `relatedTo`'s `generation` when the bytes were made from it (`null` for one stored before
   * generations were kept): stored only while it is still ready with that generation, so a frame
   * of a deleted video never lands on a new upload of its id, which always gets a generation.
   */
  relatedGeneration: string | null;
  bytes: Uint8Array;
};
