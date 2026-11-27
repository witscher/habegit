function readVarint(d: Uint8Array, pos: { i: number }): number {
  let result = 0;
  let shift = 0;
  let b: number;
  do {
    b = d[pos.i++];
    result += (b & 0x7f) * 2 ** shift;
    shift += 7;
  } while (b & 0x80);
  return result;
}

/** Apply a git delta to base, returning the target. */
export function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  const pos = { i: 0 };
  const baseSize = readVarint(delta, pos);
  if (baseSize !== base.length) throw new Error(`delta base size mismatch ${baseSize} != ${base.length}`);
  const targetSize = readVarint(delta, pos);
  const out = new Uint8Array(targetSize);
  let o = 0;
  while (pos.i < delta.length) {
    const op = delta[pos.i++];
    if (op & 0x80) {
      let off = 0;
      let size = 0;
      if (op & 0x01) off |= delta[pos.i++];
      if (op & 0x02) off |= delta[pos.i++] << 8;
      if (op & 0x04) off |= delta[pos.i++] << 16;
      if (op & 0x08) off += delta[pos.i++] * 0x1000000;
      if (op & 0x10) size |= delta[pos.i++];
      if (op & 0x20) size |= delta[pos.i++] << 8;
      if (op & 0x40) size |= delta[pos.i++] << 16;
      if (size === 0) size = 0x10000;
      if (off + size > base.length || o + size > targetSize) throw new Error("delta copy out of range");
      out.set(base.subarray(off, off + size), o);
      o += size;
    } else if (op) {
      if (o + op > targetSize) throw new Error("delta insert out of range");
      out.set(delta.subarray(pos.i, pos.i + op), o);
      pos.i += op;
      o += op;
    } else {
      throw new Error("invalid delta opcode 0");
    }
  }
  if (o !== targetSize) throw new Error("delta target size mismatch");
  return out;
}
