import { structuredPatch } from "diff";
import type { RepoStore } from "./store";
import { GitError } from "./store";
import { parseLfsPointer } from "../lib/lfs";
import { parseTag, isTreeMode, isSubmoduleMode, isSymlinkMode, type TreeEntry, type Person } from "./objects";
import { dec, isBinary, isUtf8, matchesAny, MaxHeap, ZERO_OID } from "./util";
export { merge, mergeCheck, commitFiles, type MergeArgs, type CommitFilesArgs } from "./merge";
export { importFromRemote, pushMirror } from "./client";
export { archive } from "./archive";

export interface BranchInfo {
  name: string;
  oid: string;
  summary: string;
  time: number;
  author: string;
}

export async function refsInfo(store: RepoStore, hidden: string[]) {
  const refs = store.visibleRefs(hidden);
  const head = store.headTarget();
  const branches: BranchInfo[] = [];
  const tags: { name: string; oid: string; target: string; time: number; summary: string; annotated: boolean }[] = [];
  for (const r of refs) {
    if (r.name.startsWith("refs/heads/")) {
      const row = store.sql.exec("SELECT summary, committer_time, author_name FROM commits WHERE oid=?", r.oid).toArray()[0];
      branches.push({ name: r.name.slice(11), oid: r.oid, summary: (row?.summary as string) ?? "", time: (row?.committer_time as number) ?? 0, author: (row?.author_name as string) ?? "" });
    } else if (r.name.startsWith("refs/tags/")) {
      const p = await store.peel(r.oid);
      const row = store.sql.exec("SELECT summary, committer_time FROM commits WHERE oid=?", p.oid).toArray()[0];
      tags.push({ name: r.name.slice(10), oid: r.oid, target: p.oid, time: (row?.committer_time as number) ?? 0, summary: (row?.summary as string) ?? "", annotated: r.oid !== p.oid });
    }
  }
  branches.sort((a, b) => b.time - a.time);
  tags.sort((a, b) => b.time - a.time);
  const headBranch = head.startsWith("refs/heads/") ? head.slice(11) : head;
  const headVisible = !matchesAny(head, hidden);
  return { head: headBranch, headExists: headVisible && branches.some((b) => b.name === headBranch), branches, tags, empty: refs.length === 0 };
}

export async function resolvePath(store: RepoStore, tree: string, path: string): Promise<{ mode: string; oid: string } | null> {
  const parts = path.split("/").filter(Boolean);
  let cur = { mode: "40000", oid: tree };
  for (const p of parts) {
    if (!isTreeMode(cur.mode)) return null;
    const entries = await store.readTree(cur.oid);
    const e = entries.find((x) => x.name === p);
    if (!e) return null;
    cur = { mode: e.mode, oid: e.oid };
  }
  return cur;
}

export function entryKind(mode: string): "tree" | "blob" | "submodule" | "symlink" {
  if (isTreeMode(mode)) return "tree";
  if (isSubmoduleMode(mode)) return "submodule";
  if (isSymlinkMode(mode)) return "symlink";
  return "blob";
}

export async function treeAt(store: RepoStore, commit: string, path: string) {
  const info = await store.commitInfo(commit);
  if (!info) throw new GitError("unknown commit");
  const e = await resolvePath(store, info.tree, path);
  if (!e) return null;
  if (!isTreeMode(e.mode)) {
    const m = store.objectMeta(e.oid);
    return { kind: "blob" as const, oid: e.oid, mode: e.mode, size: m?.size ?? 0 };
  }
  const entries = await store.readTree(e.oid);
  const out = entries.map((x) => ({ name: x.name, mode: x.mode, oid: x.oid, kind: entryKind(x.mode), size: isTreeMode(x.mode) ? 0 : store.objectMeta(x.oid)?.size ?? 0 }));
  out.sort((a, b) => (a.kind === "tree" ? 0 : 1) - (b.kind === "tree" ? 0 : 1) || a.name.localeCompare(b.name));
  return { kind: "tree" as const, oid: e.oid, entries: out };
}

export async function blobByOid(store: RepoStore, oid: string, maxBytes: number) {
  const o = await store.getObject(oid);
  if (!o || o.type !== "blob") return null;
  const binary = isBinary(o.data);
  const truncated = o.data.length > maxBytes;
  const data = truncated ? o.data.subarray(0, maxBytes) : o.data;
  return { oid, size: o.data.length, binary, truncated, data: data.slice(), text: binary ? null : dec.decode(data), utf8: !binary && isUtf8(data, truncated) };
}

export async function blobAt(store: RepoStore, commit: string, path: string, maxBytes: number) {
  const info = await store.commitInfo(commit);
  if (!info) throw new GitError("unknown commit");
  const e = await resolvePath(store, info.tree, path);
  if (!e || isTreeMode(e.mode)) return null;
  if (isSubmoduleMode(e.mode)) return { oid: e.oid, mode: e.mode, size: 0, binary: false, truncated: false, data: new Uint8Array(0), text: `Submodule at ${e.oid}`, utf8: true };
  const b = await blobByOid(store, e.oid, maxBytes);
  return b ? { ...b, mode: e.mode } : null;
}

/** Raw file content as a stream: an RPC result is limited to 32 MB, a stream is not. */
export async function blobStream(store: RepoStore, commit: string, path: string) {
  const info = await store.commitInfo(commit);
  const e = info && (await resolvePath(store, info.tree, path));
  if (!e || isTreeMode(e.mode) || isSubmoduleMode(e.mode)) return null;
  const o = await store.getObject(e.oid);
  if (!o || o.type !== "blob") return null;
  const data = o.data;
  let pos = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (pos < data.length) c.enqueue(data.slice(pos, (pos += 1 << 20)));
      if (pos >= data.length) c.close();
    },
  });
  return { size: data.length, binary: isBinary(data), lfs: data.length < 1024 ? parseLfsPointer(dec.decode(data)) : null, body };
}

export interface LogEntry {
  oid: string;
  parents: string[];
  tree: string;
  author: Person;
  committer: Person;
  message: string;
  summary: string;
}

async function pathOid(store: RepoStore, tree: string, path: string): Promise<string | null> {
  return (await resolvePath(store, tree, path))?.oid ?? null;
}

export async function log(store: RepoStore, start: string, opts: { path?: string; skip?: number; limit?: number; until?: string }): Promise<{ entries: LogEntry[]; hasMore: boolean }> {
  const limit = Math.min(opts.limit ?? 50, 500);
  const skip = opts.skip ?? 0;
  const path = (opts.path ?? "").replace(/^\/+|\/+$/g, "");
  const heap = new MaxHeap<string>();
  const seen = new Set<string>();
  const s = await store.commitInfo(start);
  if (!s) return { entries: [], hasMore: false };
  heap.push(s.time, start);
  seen.add(start);
  const entries: LogEntry[] = [];
  let matched = 0;
  let scanned = 0;
  while (heap.size) {
    const oid = heap.pop()!;
    const info = (await store.commitInfo(oid))!;
    scanned++;
    if (scanned > 200000) break;
    let include = true;
    let followParents = info.parents;
    if (path) {
      const mine = await pathOid(store, info.tree, path);
      if (!info.parents.length) include = mine !== null;
      else {
        include = true;
        for (const p of info.parents) {
          const pi = await store.commitInfo(p);
          if (!pi) continue;
          const theirs = await pathOid(store, pi.tree, path);
          if (theirs === mine) {
            include = false;
            // history simplification: follow only the TREESAME parent
            followParents = [p];
            break;
          }
        }
      }
    }
    if (include) {
      if (matched >= skip) {
        if (entries.length >= limit) return { entries, hasMore: true };
        const c = await store.readCommit(oid);
        entries.push({ oid, parents: c.parents, tree: c.tree, author: c.author, committer: c.committer, message: c.message, summary: c.message.split("\n", 1)[0] });
      }
      matched++;
    }
    for (const p of followParents) {
      if (seen.has(p)) continue;
      seen.add(p);
      const pi = await store.commitInfo(p);
      if (pi) heap.push(pi.time, p);
    }
  }
  return { entries, hasMore: false };
}

export async function commitDetail(store: RepoStore, oid: string) {
  const c = await store.readCommit(oid);
  return { oid, ...c, summary: c.message.split("\n", 1)[0] };
}

// ------------------------------------------------------------------ diff
export interface DiffLine {
  t: "+" | "-" | " ";
  o?: number;
  n?: number;
  s: string;
}
export interface DiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}
export interface FileDiff {
  path: string;
  oldPath?: string;
  status: "added" | "deleted" | "modified" | "renamed" | "typechange";
  oldOid?: string;
  newOid?: string;
  oldMode?: string;
  newMode?: string;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  collapsed?: string;
}

interface FlatEntry {
  mode: string;
  oid: string;
}

async function treeChanges(store: RepoStore, a: string | null, b: string | null, prefix: string, out: { path: string; a?: FlatEntry; b?: FlatEntry }[]) {
  if (a === b) return;
  const ea: TreeEntry[] = a ? await store.readTree(a) : [];
  const eb: TreeEntry[] = b ? await store.readTree(b) : [];
  const ma = new Map(ea.map((e) => [e.name, e]));
  const mb = new Map(eb.map((e) => [e.name, e]));
  const names = new Set([...ma.keys(), ...mb.keys()]);
  for (const name of [...names].sort()) {
    const x = ma.get(name);
    const y = mb.get(name);
    const p = prefix + name;
    if (x && y && x.oid === y.oid && x.mode === y.mode) continue;
    const xt = x && isTreeMode(x.mode);
    const yt = y && isTreeMode(y.mode);
    if (xt || yt) {
      await treeChanges(store, xt ? x!.oid : null, yt ? y!.oid : null, p + "/", out);
      if (x && !xt) out.push({ path: p, a: x });
      if (y && !yt) out.push({ path: p, b: y });
      continue;
    }
    out.push({ path: p, a: x, b: y });
  }
}

export async function diffCommits(store: RepoStore, base: string | null, head: string, opts: { maxFiles?: number; maxBytes?: number; context?: number; paths?: string[] }) {
  const hi = await store.commitInfo(head);
  if (!hi) throw new GitError("unknown commit " + head);
  const bi = base ? await store.commitInfo(base) : null;
  return diffTrees(store, bi?.tree ?? null, hi.tree, opts);
}

/** For files that are too different for a line diff in reasonable time: everything between the first and the last change replaced. */
export function replacedHunk(oldText: string, newText: string, context: number) {
  const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(oldText);
  const b = lines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let ea = a.length;
  let eb = b.length;
  while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) ea--, eb--;
  const from = Math.max(0, start - context);
  const after = a.slice(ea, ea + context);
  const oldLines = ea + after.length - from;
  const newLines = eb + after.length - from;
  const mark = (t: string, ls: string[]) => ls.map((l) => t + l.replace(/\n$/, ""));
  return [
    {
      oldStart: from + 1,
      newStart: from + 1,
      oldLines,
      newLines,
      lines: [...mark(" ", a.slice(from, start)), ...mark("-", a.slice(start, ea)), ...mark("+", b.slice(start, eb)), ...mark(" ", after)],
    },
  ];
}

export async function diffTrees(store: RepoStore, baseTree: string | null, headTree: string, opts: { maxFiles?: number; maxBytes?: number; context?: number; paths?: string[] }) {
  const changes: { path: string; a?: FlatEntry; b?: FlatEntry }[] = [];
  await treeChanges(store, baseTree, headTree, "", changes);
  // exact rename detection
  const added = changes.filter((c) => !c.a && c.b);
  const deleted = changes.filter((c) => c.a && !c.b);
  const renames = new Map<string, string>(); // newPath -> oldPath
  const usedDeleted = new Set<string>();
  for (const ad of added) {
    const d = deleted.find((x) => !usedDeleted.has(x.path) && x.a!.oid === ad.b!.oid);
    if (d) {
      renames.set(ad.path, d.path);
      usedDeleted.add(d.path);
    }
  }
  const maxFiles = opts.maxFiles ?? 300;
  let budget = opts.maxBytes ?? 2_000_000;
  let work = 1e8; // the diff takes time in proportion to (changed lines)²; this is a few seconds
  const files: FileDiff[] = [];
  let totalAdd = 0;
  let totalDel = 0;
  for (const c of changes) {
    if (c.a && !c.b && usedDeleted.has(c.path)) continue;
    if (opts.paths && !opts.paths.includes(c.path)) continue;
    const oldPath = renames.get(c.path);
    const a = oldPath ? deleted.find((d) => d.path === oldPath)!.a : c.a;
    const b = c.b;
    const fd: FileDiff = {
      path: c.path,
      oldPath,
      status: oldPath ? "renamed" : !a ? "added" : !b ? "deleted" : a.mode !== b.mode && (isSymlinkMode(a.mode) || isSymlinkMode(b.mode)) ? "typechange" : "modified",
      oldOid: a?.oid,
      newOid: b?.oid,
      oldMode: a?.mode,
      newMode: b?.mode,
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
    if (files.length >= maxFiles) {
      fd.collapsed = "too many files";
      files.push(fd);
      continue;
    }
    const isSub = (a && isSubmoduleMode(a.mode)) || (b && isSubmoduleMode(b.mode));
    if (isSub) {
      fd.collapsed = "submodule";
      files.push(fd);
      continue;
    }
    const ma = a ? store.objectMeta(a.oid) : null;
    const mb = b ? store.objectMeta(b.oid) : null;
    const size = (ma?.size ?? 0) + (mb?.size ?? 0);
    if (size > 1_500_000) {
      fd.collapsed = "file too large to diff";
      files.push(fd);
      continue;
    }
    const da = a ? (await store.getObject(a.oid))!.data : new Uint8Array(0);
    const db = b ? (await store.getObject(b.oid))!.data : new Uint8Array(0);
    if (isBinary(da) || isBinary(db)) {
      fd.binary = true;
      files.push(fd);
      continue;
    }
    const sa = dec.decode(da);
    const sb = dec.decode(db);
    const context = opts.context ?? 3;
    const patch = structuredPatch(oldPath ?? c.path, c.path, sa, sb, "", "", { context, maxEditLength: Math.max(1000, Math.floor(Math.sqrt(work))) });
    for (const h of patch?.hunks ?? replacedHunk(sa, sb, context)) {
      let o = h.oldStart;
      let n = h.newStart;
      const lines: DiffLine[] = [];
      for (const l of h.lines) {
        if (l.startsWith("\\")) continue;
        const t = l[0] as "+" | "-" | " ";
        const s = l.slice(1);
        if (t === "+") {
          lines.push({ t, n: n++, s });
          fd.additions++;
        } else if (t === "-") {
          lines.push({ t, o: o++, s });
          fd.deletions++;
        } else lines.push({ t: " ", o: o++, n: n++, s });
      }
      fd.hunks.push({ header: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, oldStart: h.oldStart, newStart: h.newStart, lines });
    }
    work = Math.max(0, work - 4 * Math.min(fd.additions, fd.deletions) ** 2);
    totalAdd += fd.additions;
    totalDel += fd.deletions;
    const cost = sa.length + sb.length;
    if (budget - cost < 0) {
      fd.hunks = [];
      fd.collapsed = "diff too large to display";
    }
    budget -= cost;
    files.push(fd);
  }
  return { files, additions: totalAdd, deletions: totalDel };
}

export async function commitsBetween(store: RepoStore, base: string | null, head: string, limit = 250): Promise<string[]> {
  const mb = base ? await store.mergeBase(base, head) : null;
  // ancestors of base, walked only as far down (by generation) as the commits being tested need
  const baseAnc = new Set<string>();
  let below: string[] = base && mb ? [base] : [];
  const reachesFromBase = async (c: string) => {
    const g = await store.generation(c);
    const st = below;
    below = [];
    while (st.length) {
      const x = st.pop()!;
      if (baseAnc.has(x)) continue;
      if ((await store.generation(x)) < g) {
        below.push(x);
        continue;
      }
      baseAnc.add(x);
      st.push(...((await store.commitInfo(x))?.parents ?? []));
    }
    return baseAnc.has(c);
  };
  const out: string[] = [];
  const heap = new MaxHeap<string>();
  const seen = new Set<string>([head]);
  const hi = await store.commitInfo(head);
  if (!hi) return out;
  heap.push(hi.time, head);
  while (heap.size && out.length < limit) {
    const c = heap.pop()!;
    if (await reachesFromBase(c)) continue;
    out.push(c);
    const info = (await store.commitInfo(c))!;
    for (const p of info.parents) {
      if (seen.has(p)) continue;
      seen.add(p);
      const pi = await store.commitInfo(p);
      if (pi) heap.push(pi.time, p);
    }
  }
  return out;
}

export async function compare(store: RepoStore, base: string, head: string) {
  const mb = await store.mergeBase(base, head);
  const commits = await commitsBetween(store, base, head, 250);
  const behind = (await commitsBetween(store, head, base, 1000)).length;
  const list = [];
  for (const c of commits) {
    const d = await store.readCommit(c);
    list.push({ oid: c, summary: d.message.split("\n", 1)[0], author: d.author, parents: d.parents });
  }
  return { mergeBase: mb, commits: list, ahead: commits.length, behind };
}

export async function stats(store: RepoStore) {
  const o = store.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS s FROM objects").one();
  const c = store.sql.exec("SELECT COUNT(*) AS n FROM commits").one();
  return { objects: o.n as number, bytes: o.s as number, commits: c.n as number, storageBytes: store.dbSize() };
}

export async function fileList(store: RepoStore, commit: string, max = 20000): Promise<string[]> {
  const info = await store.commitInfo(commit);
  if (!info) return [];
  const out: string[] = [];
  const stack: [string, string][] = [[info.tree, ""]];
  while (stack.length && out.length < max) {
    const [t, prefix] = stack.pop()!;
    for (const e of await store.readTree(t)) {
      if (isTreeMode(e.mode)) stack.push([e.oid, prefix + e.name + "/"]);
      else out.push(prefix + e.name);
    }
  }
  return out.sort();
}

export async function searchCode(store: RepoStore, commit: string, query: string, limit: number) {
  const info = await store.commitInfo(commit);
  if (!info) return { results: [], truncated: false };
  const q = query.toLowerCase();
  const results: { path: string; matches: { line: number; text: string }[] }[] = [];
  const stack: [string, string][] = [[info.tree, ""]];
  let scanned = 0;
  let truncated = false;
  while (stack.length) {
    const [t, prefix] = stack.pop()!;
    for (const e of await store.readTree(t)) {
      const path = prefix + e.name;
      if (isTreeMode(e.mode)) {
        stack.push([e.oid, path + "/"]);
        continue;
      }
      if (isSubmoduleMode(e.mode)) continue;
      const m = store.objectMeta(e.oid);
      if (!m || m.size > 512 * 1024) continue;
      if (++scanned > 8000) {
        truncated = true;
        break;
      }
      const nameHit = path.toLowerCase().includes(q);
      const o = await store.getObject(e.oid);
      if (!o || isBinary(o.data)) {
        if (nameHit) results.push({ path, matches: [] });
        continue;
      }
      const text = dec.decode(o.data);
      if (!nameHit && !text.toLowerCase().includes(q)) continue;
      const matches: { line: number; text: string }[] = [];
      const lines = text.split("\n");
      for (let i = 0; i < lines.length && matches.length < 5; i++) if (lines[i].toLowerCase().includes(q)) matches.push({ line: i + 1, text: lines[i].slice(0, 300) });
      results.push({ path, matches });
      if (results.length >= limit) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  results.sort((a, b) => a.path.localeCompare(b.path));
  return { results, truncated };
}

export { parseTag, ZERO_OID };

/** For each entry at `path`, find the most recent first-parent commit that changed it. */
export async function treeLastCommits(store: RepoStore, commit: string, path: string, maxScan = 4000) {
  const entriesAt = async (c: string): Promise<Map<string, string>> => {
    const info = await store.commitInfo(c);
    if (!info) return new Map();
    const e = await resolvePath(store, info.tree, path);
    if (!e || !isTreeMode(e.mode)) return new Map();
    return new Map((await store.readTree(e.oid)).map((x) => [x.name, x.oid]));
  };
  const current = await entriesAt(commit);
  const remaining = new Set(current.keys());
  const result: Record<string, { oid: string; summary: string; time: number }> = {};
  let cur: string | undefined = commit;
  let curEntries = current;
  let scanned = 0;
  while (cur && remaining.size && scanned < maxScan) {
    scanned++;
    const info = await store.commitInfo(cur);
    if (!info) break;
    const parent = info.parents[0];
    const parentEntries = parent ? await entriesAt(parent) : new Map<string, string>();
    for (const name of [...remaining]) {
      if (curEntries.get(name) !== parentEntries.get(name)) {
        const row = store.sql.exec("SELECT summary, committer_time FROM commits WHERE oid = ?", cur).toArray()[0];
        result[name] = { oid: cur, summary: (row?.summary as string) ?? "", time: (row?.committer_time as number) ?? 0 };
        remaining.delete(name);
      }
    }
    cur = parent;
    curEntries = parentEntries;
  }
  return result;
}
