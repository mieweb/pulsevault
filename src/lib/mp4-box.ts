import type { FileHandle } from 'node:fs/promises';

export type Mp4Box = { type: string; start: number; end: number };

/** Read one ISO-BMFF header and bound its payload to the enclosing box. */
export async function readMp4Box(
  file: FileHandle, header: Buffer, at: number, end: number,
): Promise<Mp4Box | null> {
  if (at + 8 > end) return null;
  const { bytesRead } = await file.read(header, 0, Math.min(16, end - at), at);
  if (bytesRead < 8) return null;
  let size = header.readUInt32BE(0);
  let headerSize = 8;
  if (size === 1) {
    if (bytesRead < 16) return null;
    const large = header.readBigUInt64BE(8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(large);
    headerSize = 16;
  } else if (size === 0) {
    size = end - at;
  }
  if (size < headerSize || size > end - at) return null;
  return { type: header.toString('latin1', 4, 8), start: at + headerSize, end: at + size };
}
