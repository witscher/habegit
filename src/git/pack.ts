import { createHash } from "node:crypto";
import { StreamReader } from "./pktline";
import { inflateFromReader } from "./zlib";
import { applyDelta } from "./delta";
import { hashObject, toHex, TYPE_NAMES, TYPE_NUM, type ObjType, enc } from "./util";

export interface PackSink {
  /** Returns true if object exists in the repository (outside this pack). */
  has(oid: string): boolean;
  /** Load an existing object (for thin-pack delta bases). */
  load(oid: string): Promise<{ type: ObjType; data: Uint8Array } | null>;
  /** Store a resolved object. compressed is the zlib stream of `data` if already available. */
  store(oid: string, type: ObjType, data: Uint8Array, compressed?: Uint8Array): Promise<void>;
}

class LRU {
  private map = new Map<string, { type: ObjType; data: Uint8Array }>();
  private bytes = 0;
  constructor(private limit: number) {}
  get(k: string) {
    const v = this.map.get(k);
    if (v) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: string, v: { type: ObjType; data: Uint8Array }) {
    if (v.data.length > this.limit / 4) return;
    if (this.map.has(k)) return;
    this.map.set(k, v);
    this.bytes += v.data.length;
    while (this.bytes > this.limit) {
      const first = this.map.keys().next().value as string;
      const fv = this.map.get(first)!;
      this.map.delete(first);
      this.bytes -= fv.data.length;
    }
  }
}

interface Deferred {
  offset: number;
  baseOid?: string;
  baseOffset?: number;
  delta: Uint8Array;
}

export interface PackResult {
  count: number;
  oids: string[];
}

export async function readPack(
  reader: StreamReader,
  sink: PackSink,
  onProgress?: (done: number, total: number) => void,
): Promise<PackResult> {
  const hdr = await reader.readBytes(12);
  if (hdr[0] !== 0x50 || hdr[1] !== 0x41 || hdr[2] !== 0x43 || hdr[3] !== 0x4b) throw new Error("not a packfile");
  const version = (hdr[4] << 24) | (hdr[5] << 16) | (hdr[6] << 8) | hdr[7];
  if (version !== 2 && version !== 3) throw new Error("unsupported pack version " + version);
  const count = ((hdr[8] << 24) >>> 0) + (hdr[9] << 16) + (hdr[10] << 8) + hdr[11];

  const byOffset = new Map<number, { oid: string; type: ObjType }>();
  const inPack = new Map<string, ObjType>();
  const cache = new LRU(40 * 1024 * 1024);
  const deferred: Deferred[] = [];
  const oids: string[] = [];

  const getBase = async (oid: string): Promise<{ type: ObjType; data: Uint8Array } | null> => {
    const c = cache.get(oid);
    if (c) return c;
    const l = await sink.load(oid);
    if (l) cache.set(oid, l);
    return l;
  };

  const finish = async (offset: number, type: ObjType, data: Uint8Array, compressed?: Uint8Array) => {
    const oid = hashObject(type, data);
    byOffset.set(offset, { oid, type });
    if (!inPack.has(oid)) {
      inPack.set(oid, type);
      oids.push(oid);
      await sink.store(oid, type, data, compressed);
    }
    cache.set(oid, { type, data });
    return oid;
  };

  for (let i = 0; i < count; i++) {
    const offset = reader.offset;
    let c = await reader.readByte();
    const typeNum = (c >> 4) & 7;
    let size = c & 0x0f;
    let shift = 4;
    while (c & 0x80) {
      c = await reader.readByte();
      size += (c & 0x7f) * 2 ** shift;
      shift += 7;
    }
    if (typeNum >= 1 && typeNum <= 4) {
      const type = TYPE_NAMES[typeNum] as ObjType;
      const { data, compressed } = await inflateFromReader(reader, size, true);
      await finish(offset, type, data, compressed);
    } else if (typeNum === 6) {
      // OFS_DELTA
      c = await reader.readByte();
      let ofs = c & 0x7f;
      while (c & 0x80) {
        c = await reader.readByte();
        ofs = (ofs + 1) * 128 + (c & 0x7f);
      }
      const baseOffset = offset - ofs;
      const { data: delta } = await inflateFromReader(reader, size, false);
      const base = byOffset.get(baseOffset);
      if (base) {
        const b = await getBase(base.oid);
        if (!b) throw new Error("ofs-delta base vanished");
        await finish(offset, b.type, applyDelta(b.data, delta));
      } else {
        deferred.push({ offset, baseOffset, delta });
      }
    } else if (typeNum === 7) {
      const baseOid = toHex(await reader.readBytes(20));
      const { data: delta } = await inflateFromReader(reader, size, false);
      if (inPack.has(baseOid) || sink.has(baseOid)) {
        const b = await getBase(baseOid);
        if (!b) throw new Error("ref-delta base missing: " + baseOid);
        await finish(offset, b.type, applyDelta(b.data, delta));
      } else {
        deferred.push({ offset, baseOid, delta });
      }
    } else {
      throw new Error("invalid pack object type " + typeNum);
    }
    if (onProgress && (i % 500 === 0 || i === count - 1)) onProgress(i + 1, count);
  }
  // trailer
  await reader.ensure(20);
  reader.pos += Math.min(20, reader.available);

  // resolve deferred deltas
  let progress = true;
  while (deferred.length && progress) {
    progress = false;
    for (let j = 0; j < deferred.length; j++) {
      const d = deferred[j];
      let baseOid: string | undefined;
      if (d.baseOffset !== undefined) baseOid = byOffset.get(d.baseOffset)?.oid;
      else if (d.baseOid && (inPack.has(d.baseOid) || sink.has(d.baseOid))) baseOid = d.baseOid;
      if (!baseOid) continue;
      const b = await getBase(baseOid);
      if (!b) continue;
      await finish(d.offset, b.type, applyDelta(b.data, d.delta));
      deferred.splice(j, 1);
      j--;
      progress = true;
    }
  }
  if (deferred.length) throw new Error(`pack has ${deferred.length} unresolved deltas (missing base objects)`);
  return { count, oids };
}

export function packObjectHeader(type: ObjType, size: number): Uint8Array {
  const bytes: number[] = [];
  let c = (TYPE_NUM[type] << 4) | (size & 0x0f);
  let s = Math.floor(size / 16);
  while (s > 0) {
    bytes.push(c | 0x80);
    c = s & 0x7f;
    s = Math.floor(s / 128);
  }
  bytes.push(c);
  return new Uint8Array(bytes);
}

export interface PackEntrySource {
  count: number;
  next(): Promise<{ type: ObjType; size: number; compressed: Uint8Array } | null>;
}

/** Produce a pack stream (raw bytes). */
export function writePackStream(src: PackEntrySource): ReadableStream<Uint8Array> {
  const hash = createHash("sha1");
  let started = false;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      if (!started) {
        started = true;
        const h = new Uint8Array(12);
        h.set(enc.encode("PACK"), 0);
        h[7] = 2;
        h[8] = (src.count >>> 24) & 0xff;
        h[9] = (src.count >>> 16) & 0xff;
        h[10] = (src.count >>> 8) & 0xff;
        h[11] = src.count & 0xff;
        hash.update(h);
        controller.enqueue(h);
        return;
      }
      // batch a few objects per pull to reduce overhead
      let bytes = 0;
      while (bytes < 256 * 1024) {
        const e = await src.next();
        if (!e) {
          const digest = new Uint8Array(hash.digest());
          controller.enqueue(digest);
          controller.close();
          finished = true;
          return;
        }
        const hdr = packObjectHeader(e.type, e.size);
        hash.update(hdr);
        hash.update(e.compressed);
        controller.enqueue(hdr);
        controller.enqueue(e.compressed);
        bytes += e.compressed.length + hdr.length;
      }
    },
  });
}
