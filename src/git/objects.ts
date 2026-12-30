import { enc, dec, toHex, fromHex, concat } from "./util";

export interface Person {
  name: string;
  email: string;
  time: number; // unix seconds
  tz: string; // e.g. +0100
}

export interface Commit {
  tree: string;
  parents: string[];
  author: Person;
  committer: Person;
  message: string;
  gpgsig?: string;
  extraHeaders?: [string, string][];
}

export interface TreeEntry {
  mode: string; // "100644", "100755", "40000", "120000", "160000"
  name: string;
  oid: string;
  raw?: Uint8Array; // name bytes when they are not valid UTF-8 (name then shows them as \xNN)
}

export interface Tag {
  object: string;
  type: string;
  tag: string;
  tagger?: Person;
  message: string;
}

export function parsePerson(s: string): Person {
  const m = /^(.*?) <(.*?)> (\d+) ([+-]\d{4})$/.exec(s.trim());
  if (!m) return { name: s, email: "", time: 0, tz: "+0000" };
  return { name: m[1], email: m[2], time: parseInt(m[3], 10), tz: m[4] };
}

export function formatPerson(p: Person): string {
  // these characters end the field early and make the commit invalid; git drops them too
  const clean = (s: string) => s.replace(/[<>\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim();
  return `${clean(p.name) || "unknown"} <${clean(p.email)}> ${p.time} ${p.tz}`;
}

function parseHeaders(text: string): { headers: [string, string][]; message: string } {
  const headers: [string, string][] = [];
  const idx = text.indexOf("\n\n");
  const head = idx >= 0 ? text.slice(0, idx) : text;
  const message = idx >= 0 ? text.slice(idx + 2) : "";
  for (const line of head.split("\n")) {
    if (line.startsWith(" ") && headers.length) {
      headers[headers.length - 1][1] += "\n" + line.slice(1);
    } else {
      const sp = line.indexOf(" ");
      headers.push([line.slice(0, sp), line.slice(sp + 1)]);
    }
  }
  return { headers, message };
}

export function parseCommit(data: Uint8Array): Commit {
  const { headers, message } = parseHeaders(dec.decode(data));
  const c: Commit = {
    tree: "",
    parents: [],
    author: { name: "", email: "", time: 0, tz: "+0000" },
    committer: { name: "", email: "", time: 0, tz: "+0000" },
    message,
    extraHeaders: [],
  };
  for (const [k, v] of headers) {
    if (k === "tree") c.tree = v;
    else if (k === "parent") c.parents.push(v);
    else if (k === "author") c.author = parsePerson(v);
    else if (k === "committer") c.committer = parsePerson(v);
    else if (k === "gpgsig") c.gpgsig = v;
    else c.extraHeaders!.push([k, v]);
  }
  return c;
}

export function serializeCommit(c: Commit): Uint8Array {
  let s = `tree ${c.tree}\n`;
  for (const p of c.parents) s += `parent ${p}\n`;
  s += `author ${formatPerson(c.author)}\n`;
  s += `committer ${formatPerson(c.committer)}\n`;
  s += "\n" + c.message;
  return enc.encode(s);
}

export function parseTag(data: Uint8Array): Tag {
  const { headers, message } = parseHeaders(dec.decode(data));
  const t: Tag = { object: "", type: "", tag: "", message };
  for (const [k, v] of headers) {
    if (k === "object") t.object = v;
    else if (k === "type") t.type = v;
    else if (k === "tag") t.tag = v;
    else if (k === "tagger") t.tagger = parsePerson(v);
  }
  return t;
}

export function serializeTag(t: Tag): Uint8Array {
  let s = `object ${t.object}\ntype ${t.type}\ntag ${t.tag}\n`;
  if (t.tagger) s += `tagger ${formatPerson(t.tagger)}\n`;
  s += "\n" + t.message;
  return enc.encode(s);
}

const nameDec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** File names are bytes in git. Names that are not UTF-8 keep their bytes, or rewriting the tree would rename (or merge) files. */
function entryName(b: Uint8Array): { name: string; raw?: Uint8Array } {
  try {
    return { name: nameDec.decode(b) };
  } catch {
    let name = "";
    for (const x of b) name += x < 0x80 ? String.fromCharCode(x) : "\\x" + x.toString(16);
    return { name, raw: b.slice() };
  }
}

export function parseTree(data: Uint8Array): TreeEntry[] {
  const out: TreeEntry[] = [];
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    const nul = data.indexOf(0, sp);
    if (sp < 0 || nul < 0) throw new Error("corrupt tree");
    const mode = dec.decode(data.subarray(i, sp));
    const name = entryName(data.subarray(sp + 1, nul));
    const oid = toHex(data.subarray(nul + 1, nul + 21));
    out.push({ mode: mode.padStart(mode === "40000" ? 5 : 6, "0"), ...name, oid });
    i = nul + 21;
  }
  return out;
}

function treeSortKey(e: TreeEntry): Uint8Array {
  const name = e.raw ?? enc.encode(e.name);
  return isTreeMode(e.mode) ? concat([name, enc.encode("/")]) : name;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

export function serializeTree(entries: TreeEntry[]): Uint8Array {
  // git orders entries by the bytes of the UTF-8 name (trees with a trailing "/")
  const keyed = entries.map((e) => ({ e, k: treeSortKey(e) }));
  const sorted = keyed.sort((a, b) => compareBytes(a.k, b.k)).map((x) => x.e);
  const parts: Uint8Array[] = [];
  for (const e of sorted) {
    const mode = e.mode === "040000" ? "40000" : e.mode;
    parts.push(enc.encode(mode + " "), e.raw ?? enc.encode(e.name), new Uint8Array(1));
    parts.push(fromHex(e.oid));
  }
  return concat(parts);
}

export function isTreeMode(mode: string): boolean {
  return mode === "40000" || mode === "040000";
}
export function isSubmoduleMode(mode: string): boolean {
  return mode === "160000";
}
export function isSymlinkMode(mode: string): boolean {
  return mode === "120000";
}

export function commitSummary(message: string): string {
  return message.split("\n", 1)[0].slice(0, 300);
}
