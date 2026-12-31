// Shared TUS protocol helpers for the test suites. Backend-agnostic: every
// helper takes an explicit `baseUrl` + `prefix` so the same code drives the
// local-filesystem tests and the S3/R2 tests.

import assert from "node:assert/strict";

export function b64(str) {
  return Buffer.from(str, "utf8").toString("base64");
}

// Minimal ISOBMFF header: "ftyp" box with brand "isom". Enough bytes for the
// MP4 sniffers to accept and for realistic-looking upload sizes.
export const MP4_HEADER = Buffer.from([
  0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, // box size + "ftyp"
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // brand "isom" + version
]);

export function makeMp4(size) {
  if (size < MP4_HEADER.length) {
    throw new Error(`makeMp4: size ${size} < header ${MP4_HEADER.length}`);
  }
  const body = Buffer.alloc(size);
  MP4_HEADER.copy(body, 0);
  for (let i = MP4_HEADER.length; i < body.length; i++) {
    body[i] = i & 0xff;
  }
  return body;
}

export async function tusCreate(
  baseUrl,
  prefix,
  { artifactId, idKey = "artifactId", filename, size, kind, relatedTo, checksum, name, appVersion, pulseFormat, headers = {} },
) {
  const parts = [`${idKey} ${b64(artifactId)}`, `filename ${b64(filename)}`];
  if (kind) parts.push(`kind ${b64(kind)}`);
  if (relatedTo) parts.push(`relatedTo ${b64(relatedTo)}`);
  if (checksum) parts.push(`checksum ${b64(checksum)}`);
  // `name` may be any UTF-8 title; b64() already encodes via a utf8 Buffer.
  if (name !== undefined) parts.push(`name ${b64(name)}`);
  if (pulseFormat !== undefined) parts.push(`pulseFormat ${b64(pulseFormat)}`);
  if (appVersion !== undefined) parts.push(`appVersion ${b64(appVersion)}`);
  return fetch(`${baseUrl}${prefix}/upload`, {
    method: "POST",
    headers: {
      "Tus-Resumable": "1.0.0",
      "Upload-Length": String(size),
      "Upload-Metadata": parts.join(","),
      ...headers,
    },
  });
}

export async function tusPatch(url, offset, body, headers = {}) {
  return fetch(url, {
    method: "PATCH",
    headers: {
      "Tus-Resumable": "1.0.0",
      "Upload-Offset": String(offset),
      "Content-Type": "application/offset+octet-stream",
      ...headers,
    },
    body,
  });
}

export async function tusDelete(url, headers = {}) {
  return fetch(url, {
    method: "DELETE",
    headers: { "Tus-Resumable": "1.0.0", ...headers },
  });
}

export async function tusHead(url) {
  return fetch(url, {
    method: "HEAD",
    headers: { "Tus-Resumable": "1.0.0" },
  });
}

// Create + single-PATCH a complete upload. Defaults to an MP4 video; pass
// `body`/`filename`/`kind` to upload something else (e.g. a .pulse project).
export async function uploadFull(
  baseUrl,
  prefix,
  { artifactId, filename = "clip.mp4", size = 1024, kind, relatedTo, checksum, name, appVersion, pulseFormat, body, headers } = {},
) {
  const payload = body ?? makeMp4(size);
  const create = await tusCreate(baseUrl, prefix, {
    artifactId,
    filename,
    size: payload.length,
    kind,
    relatedTo,
    checksum,
    name,
    appVersion,
    pulseFormat,
    headers,
  });
  assert.equal(create.status, 201, "create");
  const rawLocation = create.headers.get("location");
  assert.ok(rawLocation, "location header");
  // The server returns a relative Location; resolve it against the base URL
  // the same way real tus clients resolve it against the request URL.
  const location = new URL(rawLocation, baseUrl).href;
  const patch = await tusPatch(location, 0, payload, headers);
  assert.equal(patch.status, 204, "patch");
  return { body: payload, location };
}

// Tiny FFmpeg-generated 24x32 tomato and 32x24 blue frames. The first has no APP or
// comment segments, like a metadata-stripped title card exported by Pulse Camera.
const redFrame = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABAEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAIAAYAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AuAS7UAAAAAAH/9k=", "base64");
export const RED_CARD = Buffer.concat([redFrame.subarray(0, 2), redFrame.subarray(redFrame.indexOf(Buffer.from([0xff, 0xdb])))]);
export const BLUE_CARD = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAAAwEBAQAAAAAAAAAAAAAAAAAAAAcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAYACADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCIClp4AAAAAA//2Q==", "base64");

export function titleCardMp4(jpeg, type = 13) {
  const box = (name, ...parts) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), ...parts]);
    bytes.writeUInt32BE(bytes.length);
    return bytes;
  };
  const metadata = Buffer.alloc(8);
  metadata.writeUInt32BE(type);
  const cover = box("covr", box("data", metadata, jpeg));
  const meta = box("meta", Buffer.alloc(4), box("hdlr", Buffer.alloc(28)), box("ilst", cover));
  return Buffer.concat([makeMp4(32), box("mdat", Buffer.alloc(2000)), box("moov", box("udta", meta))]);
}
