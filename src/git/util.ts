import { createHash } from "node:crypto";

export const enc = new TextEncoder();
export const dec = new TextDecoder();
export const ZERO_OID = "0000000000000000000000000000000000000000";

export function toHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}

export function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const TYPE_NAMES = ["", "commit", "tree", "blob", "tag"] as const;
export type ObjType = "commit" | "tree" | "blob" | "tag";
export const TYPE_NUM: Record<ObjType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };

export function objectHeader(type: ObjType, size: number): Uint8Array {
  return enc.encode(`${type} ${size}\0`);
}

export function hashObject(type: ObjType, content: Uint8Array): string {
  const h = createHash("sha1");
  h.update(objectHeader(type, content.length));
  h.update(content);
  return h.digest("hex");
}

export function sha1Hex(data: Uint8Array | string): string {
  return createHash("sha1").update(data).digest("hex");
}

export function isOid(s: string | undefined | null): s is string {
  return !!s && /^[0-9a-f]{40}$/.test(s);
}

export function toArrayBuffer(u: Uint8Array): ArrayBuffer {
  if (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength) return u.buffer as ArrayBuffer;
  return u.slice().buffer as ArrayBuffer;
}

export function isBinary(data: Uint8Array): boolean {
  const n = Math.min(data.length, 8000);
  for (let i = 0; i < n; i++) if (data[i] === 0) return true;
  return false;
}

/** Valid UTF-8? Text in another encoding must not be decoded and written back, or its characters are lost. */
export function isUtf8(data: Uint8Array, truncated = false): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: truncated });
    return true;
  } catch {
    return false;
  }
}

/** Simple glob: '*' matches anything except '/', '**' matches anything. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

export function matchesAny(name: string, patterns: string[]): boolean {
  for (const p of patterns) {
    const pat = p.trim();
    if (!pat) continue;
    const full = pat.startsWith("refs/") ? pat : "refs/heads/" + pat;
    if (globToRegExp(full).test(name)) return true;
  }
  return false;
}

/** Binary max-heap keyed by number. */
export class MaxHeap<T> {
  private a: { k: number; v: T }[] = [];
  get size() {
    return this.a.length;
  }
  push(k: number, v: T) {
    const a = this.a;
    a.push({ k, v });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].k >= a[i].k) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): T | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0].v;
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].k > a[m].k) m = l;
        if (r < a.length && a[r].k > a[m].k) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

/** Branch names habeGit accepts everywhere (push, API, web editor): safe characters, no "..", no ".lock", no leading "-" or "/". */
export function validBranchName(name: string): boolean {
  return /^[A-Za-z0-9._\/-]+$/.test(name) && !name.includes("..") && !name.includes("//") && !name.startsWith("/") && !name.startsWith("-") && !name.endsWith("/") && !name.endsWith(".lock") && !name.endsWith(".");
}
