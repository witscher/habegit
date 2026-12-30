import { merge as diff3 } from "node-diff3";
import type { RepoStore } from "./store";
import { GitError } from "./store";
import { serializeTree, serializeCommit, parseTree, isTreeMode, isSubmoduleMode, isSymlinkMode, type TreeEntry, type Person } from "./objects";
import { hashObject, enc, isBinary, ZERO_OID, validBranchName } from "./util";

type Entry = { mode: string; oid: string };

interface MergeCtx {
  store: RepoStore;
  write: boolean;
  conflicts: string[];
}

async function putTree(m: MergeCtx, entries: TreeEntry[]): Promise<string> {
  const data = serializeTree(entries);
  if (m.write) return m.store.putObject("tree", data);
  return hashObject("tree", data);
}

async function putBlob(m: MergeCtx, data: Uint8Array): Promise<string> {
  if (m.write) return m.store.putObject("blob", data);
  return hashObject("blob", data);
}

function same(a?: Entry, b?: Entry) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.oid === b.oid && a.mode === b.mode;
}

function splitLines(s: string): string[] {
  return s.split(/(?<=\n)/);
}

async function mergeBlobs(m: MergeCtx, path: string, b: Entry | undefined, o: Entry, t: Entry): Promise<Entry | null> {
  if (isSubmoduleMode(o.mode) || isSubmoduleMode(t.mode) || isSymlinkMode(o.mode) || isSymlinkMode(t.mode)) {
    m.conflicts.push(path);
    return null;
  }
  const bd = b ? (await m.store.getObject(b.oid))!.data : new Uint8Array(0);
  const od = (await m.store.getObject(o.oid))!.data;
  const td = (await m.store.getObject(t.oid))!.data;
  if (isBinary(od) || isBinary(td) || isBinary(bd)) {
    m.conflicts.push(path);
    return null;
  }
  // compare bytes (latin1 maps every byte to one character), so a BOM or another encoding survives the merge
  const lines = (d: Uint8Array) => splitLines(Buffer.from(d.buffer, d.byteOffset, d.byteLength).toString("latin1"));
  const r = diff3(lines(od), lines(bd), lines(td), { excludeFalseConflicts: true } as never);
  if (r.conflict) {
    m.conflicts.push(path);
    return null;
  }
  const merged = new Uint8Array(Buffer.from((r.result as string[]).join(""), "latin1"));
  const mode = o.mode === t.mode ? o.mode : b && o.mode === b.mode ? t.mode : o.mode;
  return { mode, oid: await putBlob(m, merged) };
}

async function mergeTrees(m: MergeCtx, base: string | null, ours: string | null, theirs: string | null, prefix: string): Promise<string | null> {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  const read = async (t: string | null) => (t ? parseTree((await m.store.getObject(t))!.data) : []);
  const [eb, eo, et] = await Promise.all([read(base), read(ours), read(theirs)]);
  const mb = new Map(eb.map((e) => [e.name, e]));
  const mo = new Map(eo.map((e) => [e.name, e]));
  const mt = new Map(et.map((e) => [e.name, e]));
  const names = new Set([...mb.keys(), ...mo.keys(), ...mt.keys()]);
  const out: TreeEntry[] = [];
  for (const name of names) {
    const b = mb.get(name);
    const o = mo.get(name);
    const t = mt.get(name);
    const path = prefix + name;
    let res: Entry | undefined | null;
    if (same(o, t)) res = o;
    else if (same(b, o)) res = t;
    else if (same(b, t)) res = o;
    else {
      const bt = b && isTreeMode(b.mode);
      const ot = o && isTreeMode(o.mode);
      const tt = t && isTreeMode(t.mode);
      if ((ot || !o) && (tt || !t) && (ot || tt)) {
        // tree vs tree (or deleted: only the files the other side changed conflict)
        const sub = await mergeTrees(m, bt ? b!.oid : null, o?.oid ?? null, t?.oid ?? null, path + "/");
        res = sub ? { mode: "40000", oid: sub } : undefined;
      } else if (o && t && !ot && !tt) {
        res = await mergeBlobs(m, path, b && !bt ? b : undefined, o, t);
        if (!res) continue;
      } else {
        m.conflicts.push(path + (o && t ? " (type change)" : " (modify/delete)"));
        continue;
      }
    }
    if (res) out.push({ name, mode: res.mode, oid: res.oid, raw: (b ?? o ?? t)!.raw });
  }
  if (!out.length && prefix) return null;
  return putTree(m, out);
}

export interface MergeArgs {
  targetRef: string; // refs/heads/main
  source: string; // commit oid
  method: "merge" | "squash" | "ff";
  message: string;
  author: Person;
  expectedTarget?: string;
  dryRun?: boolean;
}

export async function mergeCheck(store: RepoStore, target: string, source: string) {
  if (target === source || (await store.isAncestor(source, target))) return { upToDate: true, fastForward: false, conflicts: [] as string[], canMerge: false, mergeBase: source };
  const ff = await store.isAncestor(target, source);
  const mb = await store.mergeBase(target, source);
  if (ff) return { upToDate: false, fastForward: true, conflicts: [], canMerge: true, mergeBase: mb };
  const m: MergeCtx = { store, write: false, conflicts: [] };
  const bi = mb ? await store.commitInfo(mb) : null;
  const ti = (await store.commitInfo(target))!;
  const si = (await store.commitInfo(source))!;
  await mergeTrees(m, bi?.tree ?? null, ti.tree, si.tree, "");
  return { upToDate: false, fastForward: false, conflicts: m.conflicts, canMerge: m.conflicts.length === 0, mergeBase: mb };
}

export async function merge(store: RepoStore, a: MergeArgs): Promise<{ oid: string; fastForward: boolean }> {
  const target = store.getRef(a.targetRef);
  if (!target) throw new GitError("target branch does not exist");
  if (a.expectedTarget && a.expectedTarget !== target) throw new GitError("target branch moved; reload and try again");
  const ti = (await store.commitInfo(target))!;
  const si = await store.commitInfo(a.source);
  if (!si) throw new GitError("source commit not found");
  if (await store.isAncestor(a.source, target)) throw new GitError("nothing to merge: already up to date");
  const ff = await store.isAncestor(target, a.source);
  let newOid: string;
  if (a.method === "ff") {
    if (!ff) throw new GitError("fast-forward not possible; rebase the source branch");
    newOid = a.source;
  } else {
    let tree: string;
    if (ff) tree = si.tree;
    else {
      const mb = await store.mergeBase(target, a.source);
      const bi = mb ? await store.commitInfo(mb) : null;
      const m: MergeCtx = { store, write: true, conflicts: [] };
      const t = await mergeTrees(m, bi?.tree ?? null, ti.tree, si.tree, "");
      if (m.conflicts.length) throw new GitError("merge conflicts: " + m.conflicts.join(", "));
      tree = t!;
    }
    const parents = a.method === "squash" ? [target] : [target, a.source];
    const commit = serializeCommit({ tree, parents, author: a.author, committer: a.author, message: a.message.endsWith("\n") ? a.message : a.message + "\n" });
    newOid = await store.putObject("commit", commit);
  }
  const r = store.applyRefUpdates([{ ref: a.targetRef, old: target, new: newOid }], true);
  const err = r.get(a.targetRef);
  if (err) throw new GitError(err);
  return { oid: newOid, fastForward: a.method === "ff" };
}

export interface FileChange {
  path: string;
  content?: string; // utf-8 text
  base64?: string; // binary content
  delete?: boolean;
  executable?: boolean;
  fromPath?: string; // move/rename
  create?: boolean; // fail when the path already exists
}

export interface CommitFilesArgs {
  branch: string;
  expectedOid: string | null; // current branch head (null if creating)
  startFrom?: string; // base commit when creating a new branch
  changes: FileChange[];
  message: string;
  author: Person;
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function validPath(p: string) {
  const parts = p.split("/");
  return p.length > 0 && !p.startsWith("/") && !p.includes("\0") && parts.every((x) => x && x !== "." && x !== ".." && x !== ".git");
}

export async function commitFiles(store: RepoStore, a: CommitFilesArgs): Promise<{ oid: string }> {
  const ref = "refs/heads/" + a.branch;
  const current = store.getRef(ref);
  if (!current && !validBranchName(a.branch)) throw new GitError("invalid branch name");
  if ((current ?? null) !== (a.expectedOid ?? null)) {
    if (!(current === null && a.expectedOid === null)) throw new GitError("branch has moved since you started editing; reload and retry");
  }
  const parentOid = current ?? a.startFrom ?? null;
  const parentInfo = parentOid ? await store.commitInfo(parentOid) : null;
  if (parentOid && !parentInfo) throw new GitError("base commit not found");

  // apply changes to tree
  type Node = { entries: Map<string, TreeEntry>; dirty: boolean; children: Map<string, Node> };
  const load = async (oid: string | null): Promise<Node> => ({ entries: new Map((oid ? await store.readTree(oid) : []).map((e) => [e.name, e])), dirty: false, children: new Map() });
  const root = await load(parentInfo?.tree ?? null);
  const getDir = async (path: string[], create: boolean): Promise<Node | null> => {
    let node = root;
    for (const part of path) {
      let child = node.children.get(part);
      if (!child) {
        const e = node.entries.get(part);
        if (e && !isTreeMode(e.mode)) {
          if (!create) return null;
          throw new GitError(`'${part}' is a file, not a directory`);
        }
        if (!e && !create) return null;
        child = await load(e ? e.oid : null);
        node.children.set(part, child);
      }
      node = child;
    }
    return node;
  };
  const markDirty = async (path: string[]) => {
    let node = root;
    root.dirty = true;
    for (const part of path) {
      node = node.children.get(part)!;
      node.dirty = true;
    }
  };
  const removeFile = async (p: string): Promise<TreeEntry | null> => {
    const parts = p.split("/");
    const name = parts.pop()!;
    const dir = await getDir(parts, false);
    if (!dir) return null;
    const e = dir.entries.get(name);
    if (!e || isTreeMode(e.mode)) return null;
    dir.entries.delete(name);
    await markDirty(parts);
    return e;
  };
  for (const ch of a.changes) {
    if (!validPath(ch.path)) throw new GitError("invalid path: " + ch.path);
    let prev: TreeEntry | null = null;
    if (ch.fromPath && ch.fromPath !== ch.path) {
      if (!validPath(ch.fromPath)) throw new GitError("invalid path: " + ch.fromPath);
      prev = await removeFile(ch.fromPath);
      if (!prev) throw new GitError("file not found: " + ch.fromPath);
    }
    if (ch.delete) {
      if (!(await removeFile(ch.path))) throw new GitError("file not found: " + ch.path);
      continue;
    }
    const parts = ch.path.split("/");
    const name = parts.pop()!;
    const dir = (await getDir(parts, true))!;
    const existing = dir.entries.get(name);
    if ((existing && isTreeMode(existing.mode)) || dir.children.get(name)?.dirty) throw new GitError(`'${ch.path}' is a directory`);
    if (existing && (ch.create || prev)) throw new GitError(`'${ch.path}' already exists`);
    if (existing && isSubmoduleMode(existing.mode)) throw new GitError(`'${ch.path}' is a submodule`);
    let oid: string;
    if (ch.content !== undefined) oid = await store.putObject("blob", enc.encode(ch.content));
    else if (ch.base64 !== undefined) oid = await store.putObject("blob", b64decode(ch.base64));
    else if (prev) oid = prev.oid;
    else throw new GitError("no content for " + ch.path);
    const mode = ch.executable === undefined ? existing?.mode ?? prev?.mode ?? "100644" : ch.executable ? "100755" : "100644";
    dir.entries.set(name, { name, mode, oid, raw: existing?.raw });
    await markDirty(parts);
  }
  const write = async (node: Node): Promise<string | null> => {
    for (const [name, child] of node.children) {
      if (!child.dirty) continue;
      const oid = await write(child);
      if (oid) node.entries.set(name, { name, mode: "40000", oid, raw: node.entries.get(name)?.raw });
      else node.entries.delete(name);
    }
    if (!node.entries.size && node !== root) return null;
    return store.putObject("tree", serializeTree([...node.entries.values()]));
  };
  const tree = (await write(root))!;
  if (parentInfo && tree === parentInfo.tree) throw new GitError("no changes to commit");
  const commit = serializeCommit({ tree, parents: parentOid ? [parentOid] : [], author: a.author, committer: a.author, message: a.message.endsWith("\n") ? a.message : a.message + "\n" });
  const oid = await store.putObject("commit", commit);
  const r = store.applyRefUpdates([{ ref, old: current ?? ZERO_OID, new: oid }], true);
  const err = r.get(ref);
  if (err) throw new GitError(err);
  return { oid };
}
