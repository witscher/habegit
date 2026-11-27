import { enc, dec, concat } from "./util";

export const FLUSH = enc.encode("0000");
export const DELIM = enc.encode("0001");
export const RESPONSE_END = enc.encode("0002");

export function pkt(data: string | Uint8Array): Uint8Array {
  const body = typeof data === "string" ? enc.encode(data) : data;
  const len = (body.length + 4).toString(16).padStart(4, "0");
  const out = new Uint8Array(body.length + 4);
  out.set(enc.encode(len), 0);
  out.set(body, 4);
  return out;
}

export function pktLines(lines: string[]): Uint8Array {
  return concat(lines.map((l) => pkt(l)));
}

export type PktItem = { type: "data"; data: Uint8Array } | { type: "flush" } | { type: "delim" } | { type: "end" };

/** Parse all pkt-lines from a fully-buffered body. Returns items and the offset after the last parsed item. */
export function parsePktLines(buf: Uint8Array, stopAtFlushCount = Infinity): { items: PktItem[]; offset: number } {
  const items: PktItem[] = [];
  let o = 0;
  let flushes = 0;
  while (o + 4 <= buf.length) {
    const len = parseInt(dec.decode(buf.subarray(o, o + 4)), 16);
    if (Number.isNaN(len)) throw new Error("invalid pkt-line length");
    if (len === 0) {
      items.push({ type: "flush" });
      o += 4;
      if (++flushes >= stopAtFlushCount) break;
      continue;
    }
    if (len === 1) {
      items.push({ type: "delim" });
      o += 4;
      continue;
    }
    if (len === 2) {
      items.push({ type: "end" });
      o += 4;
      continue;
    }
    if (len < 4 || o + len > buf.length) throw new Error("truncated pkt-line");
    items.push({ type: "data", data: buf.subarray(o + 4, o + len) });
    o += len;
  }
  return { items, offset: o };
}

export function pktText(item: PktItem): string | null {
  if (item.type !== "data") return null;
  let s = dec.decode(item.data);
  if (s.endsWith("\n")) s = s.slice(0, -1);
  return s;
}

/** Sideband multiplexing helper. */
export function sideband(band: 1 | 2 | 3, data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const MAX = 65515;
  for (let i = 0; i < data.length; i += MAX) {
    const chunk = data.subarray(i, Math.min(i + MAX, data.length));
    const b = new Uint8Array(chunk.length + 1);
    b[0] = band;
    b.set(chunk, 1);
    out.push(pkt(b));
  }
  if (data.length === 0) {
    out.push(pkt(new Uint8Array([band])));
  }
  return out;
}

/**
 * Incremental reader over a ReadableStream of bytes.
 */
export class StreamReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  buf: Uint8Array = new Uint8Array(0);
  pos = 0;
  done = false;
  consumedTotal = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  get available(): number {
    return this.buf.length - this.pos;
  }

  /** Read one more chunk from the underlying stream. Returns false at EOF. */
  async fill(): Promise<boolean> {
    if (this.done) return false;
    for (;;) {
      const { value, done } = await this.reader.read();
      if (done) {
        this.done = true;
        return false;
      }
      if (!value || value.length === 0) continue;
      const v = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
      const rest = this.buf.subarray(this.pos);
      if (rest.length === 0) this.buf = v;
      else this.buf = concat([rest, v]);
      this.consumedTotal += this.pos;
      this.pos = 0;
      return true;
    }
  }

  async ensure(n: number): Promise<boolean> {
    while (this.available < n) {
      if (!(await this.fill())) return false;
    }
    return true;
  }

  async readBytes(n: number): Promise<Uint8Array> {
    if (!(await this.ensure(n))) throw new Error("unexpected end of stream");
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  async readByte(): Promise<number> {
    if (!(await this.ensure(1))) throw new Error("unexpected end of stream");
    return this.buf[this.pos++];
  }

  get offset(): number {
    return this.consumedTotal + this.pos;
  }

  /** Read a pkt-line. Returns null at EOF. */
  async readPkt(): Promise<PktItem | null> {
    if (!(await this.ensure(4))) {
      if (this.available === 0) return null;
      throw new Error("truncated pkt-line header");
    }
    const len = parseInt(dec.decode(this.buf.subarray(this.pos, this.pos + 4)), 16);
    if (Number.isNaN(len)) throw new Error("invalid pkt-line");
    if (len < 4) {
      this.pos += 4;
      return len === 0 ? { type: "flush" } : len === 1 ? { type: "delim" } : { type: "end" };
    }
    const data = (await this.readBytes(len)).subarray(4);
    return { type: "data", data: data.slice() };
  }

  async readRest(): Promise<Uint8Array> {
    while (await this.fill()) {}
    const out = this.buf.subarray(this.pos);
    this.pos = this.buf.length;
    return out;
  }

  cancel() {
    this.reader.cancel().catch(() => {});
  }
}

/** Turn a sideband-multiplexed pkt stream (band 1 = data) into a plain byte stream. */
export function demuxSideband(reader: StreamReader, onProgress?: (msg: string) => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const item = await reader.readPkt();
        if (!item || item.type === "flush") {
          controller.close();
          return;
        }
        if (item.type !== "data" || item.data.length === 0) continue;
        const band = item.data[0];
        if (band === 1) {
          controller.enqueue(item.data.subarray(1));
          return;
        }
        if (band === 2) onProgress?.(dec.decode(item.data.subarray(1)));
        if (band === 3) {
          controller.error(new Error("remote error: " + dec.decode(item.data.subarray(1))));
          return;
        }
      }
    },
  });
}
