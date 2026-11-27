import { inflateSync, deflateSync } from "node:zlib";
import { Inflate } from "pako";
import type { StreamReader } from "./pktline";

export function inflate(data: Uint8Array): Uint8Array {
  const out = inflateSync(data);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function deflate(data: Uint8Array, level = 6): Uint8Array {
  const out = deflateSync(data, { level });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Inflate one zlib stream from the reader's current position, consuming exactly
 * the compressed bytes. Optionally keeps a copy of the compressed bytes.
 */
export async function inflateFromReader(
  reader: StreamReader,
  expectedSize: number,
  keepCompressed: boolean,
): Promise<{ data: Uint8Array; compressed?: Uint8Array }> {
  const chunkSize = Math.max(16384, Math.min(expectedSize + 64, 1 << 20));
  const inf = new Inflate({ chunkSize });
  const pieces: Uint8Array[] = [];
  for (;;) {
    if (reader.available === 0) {
      if (!(await reader.fill())) throw new Error("unexpected end of pack data");
    }
    const chunk = reader.buf.subarray(reader.pos);
    inf.push(chunk, false);
    if (inf.err) throw new Error("zlib error in pack: " + inf.msg);
    if (inf.ended) {
      const used = chunk.length - (inf as unknown as { strm: { avail_in: number } }).strm.avail_in;
      if (keepCompressed) pieces.push(chunk.subarray(0, used));
      reader.pos += used;
      break;
    }
    if (keepCompressed) pieces.push(chunk);
    reader.pos += chunk.length;
  }
  const data = (inf.result as Uint8Array | undefined) ?? new Uint8Array(0);
  if (data.length !== expectedSize) throw new Error(`pack object size mismatch: ${data.length} != ${expectedSize}`);
  let compressed: Uint8Array | undefined;
  if (keepCompressed) {
    if (pieces.length === 1) compressed = pieces[0].slice();
    else {
      let n = 0;
      for (const p of pieces) n += p.length;
      compressed = new Uint8Array(n);
      let o = 0;
      for (const p of pieces) {
        compressed.set(p, o);
        o += p.length;
      }
    }
  }
  return { data, compressed };
}
