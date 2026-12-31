import { open, type FileHandle } from 'node:fs/promises';
import { readMp4Box } from './mp4-box.js';
import type { PulseVaultArtifactMeta, PulseVaultStorage } from '../storage/types.js';

type TitleCard = { jpeg: Buffer; width: number; height: number };

/** Check the JPEG framing and dimensions without decompressing pixels or relying on a JFIF tag. */
function jpegCard(jpeg: Buffer): TitleCard | null {
  if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8) return null;
  let width = 0;
  let height = 0;
  let scan = false;
  let pos = 2;
  while (pos < jpeg.length) {
    if (jpeg[pos++] !== 0xff) return null;
    while (jpeg[pos] === 0xff) pos++;
    const marker = jpeg[pos++];
    if (!marker) return null;
    if (marker === 0xd9) return scan && pos === jpeg.length ? { jpeg, width, height } : null;
    if (marker >= 0xd0 && marker <= 0xd8) return null;
    if (pos + 2 > jpeg.length) return null;
    const length = jpeg.readUInt16BE(pos);
    if (length < 2 || pos + length > jpeg.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      // One 8-bit baseline, extended sequential or progressive frame.
      if (width || marker > 0xc2 || length < 11 || jpeg[pos + 2] !== 8 ||
          length !== 8 + 3 * jpeg[pos + 7]!) return null;
      height = jpeg.readUInt16BE(pos + 3);
      width = jpeg.readUInt16BE(pos + 5);
      if (!width || !height || width > 2048 || height > 2048) return null;
    }
    if (marker === 0xda && (!width || length < 8 || length !== 6 + 2 * jpeg[pos + 2]!)) return null;
    pos += length;
    if (marker !== 0xda) continue;
    // Skip entropy-coded data, including stuffed FF bytes and restart markers.
    const start = pos;
    while (pos < jpeg.length) {
      const next = jpeg.indexOf(0xff, pos);
      if (next < 0) return null;
      const following = jpeg[next + 1];
      if (following === undefined) return null;
      pos = next;
      if (following !== 0 && (following < 0xd0 || following > 0xd7)) break;
      pos += 2;
    }
    if (pos === start) return null;
    scan = true;
  }
  return null;
}

/** Follow only the expected parent chain. Seek over mdat and tracks, even when moov comes last. */
async function readCover(file: FileHandle): Promise<TitleCard | null> {
  const header = Buffer.alloc(16);
  let end = (await file.stat()).size;
  let offset = 0;
  let remaining = 128;
  for (const target of ['moov', 'udta', 'meta', 'ilst', 'covr', 'data']) {
    for (;;) {
      if (--remaining < 0) return null;
      const box = await readMp4Box(file, header, offset, end);
      if (!box) return null;
      if (box.type === target) {
        end = box.end;
        offset = box.start + (target === 'meta' ? 4 : 0);
        break;
      }
      offset = box.end;
    }
  }
  // The data box starts with the iTunes type (13 = JPEG) and the locale.
  const length = end - offset;
  if (length <= 8 || length > 8 + 512 * 1024) return null;
  const data = Buffer.alloc(length);
  if ((await file.read(data, 0, length, offset)).bytesRead !== length || data.readUInt32BE(0) !== 13) return null;
  return jpegCard(data.subarray(8));
}

/**
 * Read a finished local mp4-v1's title card without storing a second copy. Hosts must authorize
 * access before calling. Check the generation again after reading the file, since a replacement
 * can reuse both the artifact ID and its path.
 */
export async function readPublishedTitleCard(
  storage: PulseVaultStorage & { getLocalPath?: (id: string) => Promise<string | null> },
  video: PulseVaultArtifactMeta,
): Promise<TitleCard | null> {
  if (!video.ready || video.kind !== 'video' || video.pulseFormat !== 'mp4-v1' || !video.generation) return null;
  try {
    const path = await storage.getLocalPath?.(video.artifactId);
    if (!path) return null;
    const file = await open(path, 'r');
    try {
      const card = await readCover(file);
      if (!card) return null;
      const current = await storage.describeArtifact?.(video.artifactId);
      return current?.ready && current.generation === video.generation ? card : null;
    } finally {
      await file.close();
    }
  } catch {
    // A removed file or unreadable optional tag must leave ordinary playback available.
    return null;
  }
}
