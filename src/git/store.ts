import { DurableObject } from "cloudflare:workers";
import type { Env, GitCtx } from "../env";
import { deflate, inflate } from "./zlib";
import { parseCommit, parseTree, parseTag, commitSummary, isTreeMode, isSubmoduleMode, type TreeEntry, type Commit } from "./objects";
import { hashObject, toArrayBuffer, isOid, type ObjType, TYPE_NAMES, TYPE_NUM, matchesAny, MaxHeap } from "./util";
import { parseLfsPointer } from "../lib/lfs";
import type { PackSink, PackEntrySource } from "./pack";
import { handleGitRequest } from "./protocol";
import * as ops from "./ops";

const INLINE_LIMIT = 4 * 1024 * 1024;

export interface CommitInfo {
  oid: string;
  tree: string;
  parents: string[];
  time: number;
  gen: number | null;
}

export interface RefRow {
  name: string;
  oid: string;
}

class BoundedMap<K, V> extends Map<K, V> {
  constructor(private max: number) {
    super();
  }
  set(k: K, v: V) {
    if (this.size >= this.max) {
      const first = this.keys().next().value as K;
      this.delete(first);
    }
    return super.set(k, v);
  }
}

export class RepoStore extends DurableObject<Env> {
  sql: SqlStorage;
  private commitCache = new BoundedMap<string, CommitInfo>(60000);
  private objCache = new BoundedMap<string, { type: ObjType; data: Uint8Array }>(4000);
  private objCacheBytes = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type INTEGER NOT NULL, size INTEGER NOT NULL, loc INTEGER NOT NULL DEFAULT 0, data BLOB);
      CREATE TABLE IF NOT EXISTS commits (oid TEXT PRIMARY KEY, tree TEXT NOT NULL, parents TEXT NOT NULL, author_name TEXT, author_email TEXT, author_time INTEGER, committer_time INTEGER NOT NULL, summary TEXT, gen INTEGER);
      CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
  }

  dbSize(): number {
    return this.ctx.storage.sql.databaseSize;
  }
  waitUntil(p: Promise<unknown>) {
    this.ctx.waitUntil(p);
  }

  // ---------------------------------------------------------------- meta
  getMeta(key: string): string | null {
    const r = this.sql.exec("SELECT value FROM meta WHERE key=?", key).toArray();
    return r.length ? (r[0].value as string) : null;
  }
  setMeta(key: string, value: string) {
    this.sql.exec("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, value);
  }
  private r2Key(oid: string) {
    return `objects/${this.ctx.id.toString()}/${oid}`;
  }

  // ---------------------------------------------------------------- objects
  has(oid: string): boolean {
    return this.sql.exec("SELECT 1 FROM objects WHERE oid=?", oid).toArray().length > 0;
  }

  objectMeta(oid: string): { type: ObjType; size: number } | null {
    const r = this.sql.exec("SELECT type, size FROM objects WHERE oid=?", oid).toArray();
    if (!r.length) return null;
    return { type: TYPE_NAMES[r[0].type as number] as ObjType, size: r[0].size as number };
  }

  async rawObject(oid: string): Promise<{ type: ObjType; size: number; compressed: Uint8Array } | null> {
    const r = this.sql.exec("SELECT type, size, loc, data FROM objects WHERE oid=?", oid).toArray();
    if (!r.length) return null;
    const row = r[0];
    let compressed: Uint8Array;
    if ((row.loc as number) === 1) {
      const obj = await this.env.BLOBS.get(this.r2Key(oid));
      if (!obj) throw new Error("object data missing in R2: " + oid);
      compressed = new Uint8Array(await obj.arrayBuffer());
    } else {
      compressed = new Uint8Array(row.data as ArrayBuffer);
    }
    return { type: TYPE_NAMES[row.type as number] as ObjType, size: row.size as number, compressed };
  }

  async getObject(oid: string): Promise<{ type: ObjType; data: Uint8Array } | null> {
    const c = this.objCache.get(oid);
    if (c) return c;
    const raw = await this.rawObject(oid);
    if (!raw) return null;
    const v = { type: raw.type, data: inflate(raw.compressed) };
    if (v.type !== "blob" && v.data.length < 256 * 1024) {
      this.objCache.set(oid, v);
    }
    return v;
  }

  async getTyped(oid: string, type: ObjType): Promise<Uint8Array> {
    const o = await this.getObject(oid);
    if (!o) throw new GitError(`object ${oid} not found`);
    if (o.type !== type) throw new GitError(`object ${oid} is a ${o.type}, expected ${type}`);
    return o.data;
  }

  async storeObject(oid: string, type: ObjType, data: Uint8Array, compressed?: Uint8Array): Promise<void> {
    if (this.has(oid)) return;
    const comp = compressed ?? deflate(data, 6);
    if (comp.length > INLINE_LIMIT) {
      await this.env.BLOBS.put(this.r2Key(oid), comp);
      this.sql.exec("INSERT OR IGNORE INTO objects(oid,type,size,loc,data) VALUES(?,?,?,1,NULL)", oid, TYPE_NUM[type], data.length);
    } else {
      this.sql.exec("INSERT OR IGNORE INTO objects(oid,type,size,loc,data) VALUES(?,?,?,0,?)", oid, TYPE_NUM[type], data.length, toArrayBuffer(comp));
    }
    if (type === "commit") this.indexCommit(oid, data);
  }

  async putObject(type: ObjType, data: Uint8Array): Promise<string> {
    const oid = hashObject(type, data);
    await this.storeObject(oid, type, data);
    return oid;
  }

  private indexCommit(oid: string, data: Uint8Array): CommitInfo {
    const c = parseCommit(data);
    this.sql.exec(
      "INSERT OR IGNORE INTO commits(oid,tree,parents,author_name,author_email,author_time,committer_time,summary,gen) VALUES(?,?,?,?,?,?,?,?,NULL)",
      oid,
      c.tree,
      c.parents.join(" "),
      c.author.name,
      c.author.email,
      c.author.time,
      c.committer.time,
      commitSummary(c.message),
    );
    const info: CommitInfo = { oid, tree: c.tree, parents: c.parents, time: c.committer.time, gen: null };
    this.commitCache.set(oid, info);
    return info;
  }

  packSink(): PackSink {
    return {
      has: (oid) => this.has(oid),
      load: (oid) => this.getObject(oid),
      store: (oid, type, data, compressed) => this.storeObject(oid, type, data, compressed),
    };
  }

  packSource(oids: { oid: string }[]): PackEntrySource {
    let i = 0;
    return {
      count: oids.length,
      next: async () => {
        if (i >= oids.length) return null;
        const oid = oids[i++].oid;
        const raw = await this.rawObject(oid);
        if (!raw) throw new GitError("missing object " + oid);
        return { type: raw.type, size: raw.size, compressed: raw.compressed };
      },
    };
  }

  // ---------------------------------------------------------------- commits
  async commitInfo(oid: string): Promise<CommitInfo | null> {
    const c = this.commitCache.get(oid);
    if (c) return c;
    const r = this.sql.exec("SELECT tree, parents, committer_time, gen FROM commits WHERE oid=?", oid).toArray();
    if (r.length) {
      const p = r[0].parents as string;
      const info: CommitInfo = {
        oid,
        tree: r[0].tree as string,
        parents: p ? p.split(" ") : [],
        time: r[0].committer_time as number,
        gen: (r[0].gen as number | null) ?? null,
      };
      this.commitCache.set(oid, info);
      return info;
    }
    const o = await this.getObject(oid);
    if (!o || o.type !== "commit") return null;
    return this.indexCommit(oid, o.data);
  }

  async readCommit(oid: string): Promise<Commit> {
    return parseCommit(await this.getTyped(oid, "commit"));
  }

  async readTree(oid: string): Promise<TreeEntry[]> {
    return parseTree(await this.getTyped(oid, "tree"));
  }

  /** Generation number (1 + max parent gen); missing parents count as 0. */
  async generation(oid: string): Promise<number> {
    const start = await this.commitInfo(oid);
    if (!start) return 0;
    if (start.gen != null) return start.gen;
    const stack: CommitInfo[] = [start];
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.gen != null) {
        stack.pop();
        continue;
      }
      let max = 0;
      let pending = false;
      for (const p of top.parents) {
        const pi = await this.commitInfo(p);
        if (!pi) continue;
        if (pi.gen == null) {
          stack.push(pi);
          pending = true;
        } else if (pi.gen > max) max = pi.gen;
      }
      if (!pending) {
        top.gen = max + 1;
        this.sql.exec("UPDATE commits SET gen=? WHERE oid=?", top.gen, top.oid);
        stack.pop();
      }
    }
    return start.gen!;
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const ga = await this.generation(ancestor);
    if (!ga) return false;
    const seen = new Set<string>([descendant]);
    const queue = [descendant];
    while (queue.length) {
      const cur = queue.pop()!;
      const info = await this.commitInfo(cur);
      if (!info) continue;
      for (const p of info.parents) {
        if (p === ancestor) return true;
        if (seen.has(p)) continue;
        seen.add(p);
        const g = await this.generation(p);
        if (g > ga) queue.push(p);
      }
    }
    return false;
  }

  /** Best common ancestor(s) using generation-number guided walk. Returns one merge base or null. */
  async mergeBase(a: string, b: string): Promise<string | null> {
    if (a === b) return a;
    if (await this.isAncestor(a, b)) return a;
    if (await this.isAncestor(b, a)) return b;
    const flags = new Map<string, number>(); // 1 = from a, 2 = from b
    const heap: { oid: string; gen: number }[] = [];
    const push = async (oid: string, f: number) => {
      const old = flags.get(oid) ?? 0;
      if ((old | f) === old) return;
      flags.set(oid, old | f);
      heap.push({ oid, gen: await this.generation(oid) });
    };
    await push(a, 1);
    await push(b, 2);
    const results: string[] = [];
    while (heap.length) {
      heap.sort((x, y) => x.gen - y.gen);
      const { oid } = heap.pop()!;
      const f = flags.get(oid)!;
      if (f === 3) {
        if (!results.length) results.push(oid);
        // stop exploring beyond a found base
        continue;
      }
      if (results.length) {
        const g = await this.generation(results[0]);
        if ((await this.generation(oid)) < g) continue;
      }
      const info = await this.commitInfo(oid);
      if (!info) continue;
      for (const p of info.parents) await push(p, f);
    }
    return results[0] ?? null;
  }

  // ---------------------------------------------------------------- refs
  listRefs(): RefRow[] {
    return this.sql.exec("SELECT name, oid FROM refs ORDER BY name").toArray() as unknown as RefRow[];
  }

  getRef(name: string): string | null {
    const r = this.sql.exec("SELECT oid FROM refs WHERE name=?", name).toArray();
    return r.length ? (r[0].oid as string) : null;
  }

  headTarget(): string {
    return this.getMeta("HEAD") ?? "refs/heads/main";
  }

  setHead(ref: string) {
    this.setMeta("HEAD", ref);
  }

  visibleRefs(hidden: string[]): RefRow[] {
    const refs = this.listRefs();
    if (!hidden.length) return refs;
    return refs.filter((r) => !matchesAny(r.name, hidden));
  }

  /**
   * Atomically apply ref updates (compare-and-swap). Returns per-ref error or null.
   */
  applyRefUpdates(updates: { ref: string; old: string; new: string }[], atomic: boolean): Map<string, string | null> {
    const result = new Map<string, string | null>();
    const ZERO = "0".repeat(40);
    const check = () => {
      for (const u of updates) {
        const cur = this.getRef(u.ref);
        if (u.old === ZERO ? cur !== null : cur !== u.old) {
          result.set(u.ref, "stale info (ref changed concurrently)");
        } else result.set(u.ref, null);
      }
      // like git: "a" and "a/b" cannot both exist (clients could not store them)
      const gone = new Set(updates.filter((u) => u.new === ZERO && !result.get(u.ref)).map((u) => u.ref));
      const created: string[] = [];
      for (const u of updates) {
        if (u.new === ZERO || u.old !== ZERO || result.get(u.ref)) continue;
        const parts = u.ref.split("/");
        const parents = parts.slice(3).map((_, i) => parts.slice(0, i + 3).join("/"));
        const below = this.sql.exec("SELECT name FROM refs WHERE name >= ? AND name < ?", u.ref + "/", u.ref + "0").toArray().map((r) => r.name as string);
        const clash =
          [...parents.filter((p) => this.getRef(p)), ...below].find((n) => !gone.has(n)) ?? created.find((n) => parents.includes(n) || n.startsWith(u.ref + "/"));
        if (clash) result.set(u.ref, `cannot create '${u.ref}': '${clash}' exists`);
        else created.push(u.ref);
      }
    };
    this.ctx.storage.transactionSync(() => {
      check();
      const anyFail = [...result.values()].some((v) => v);
      if (atomic && anyFail) {
        for (const u of updates) if (!result.get(u.ref)) result.set(u.ref, "atomic push failed");
        return;
      }
      for (const u of updates) {
        if (result.get(u.ref)) continue;
        if (u.new === ZERO) this.sql.exec("DELETE FROM refs WHERE name=?", u.ref);
        else this.sql.exec("INSERT INTO refs(name,oid) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET oid=excluded.oid", u.ref, u.new);
      }
    });
    if (!this.getRef(this.headTarget())) {
      // repoint HEAD to a sensible branch if the current one doesn't exist
      const heads = this.listRefs().filter((r) => r.name.startsWith("refs/heads/"));
      const pick = heads.find((h) => h.name === "refs/heads/main") ?? heads.find((h) => h.name === "refs/heads/master") ?? heads[0];
      if (pick && !this.getMeta("HEAD_EXPLICIT")) this.setHead(pick.name);
    }
    return result;
  }

  /** Peel tags to the underlying object. */
  async peel(oid: string): Promise<{ oid: string; type: ObjType }> {
    let cur = oid;
    for (let i = 0; i < 10; i++) {
      const m = this.objectMeta(cur);
      if (!m) throw new GitError("missing object " + cur);
      if (m.type !== "tag") return { oid: cur, type: m.type };
      cur = parseTag(await this.getTyped(cur, "tag")).object;
    }
    throw new GitError("tag chain too deep");
  }

  /** Resolve a revision string: full oid, short oid, branch, tag, ref, HEAD. Returns commit oid. */
  async resolveCommit(rev: string, hidden: string[] = []): Promise<string | null> {
    // support <rev>~N and <rev>^ / <rev>^N suffixes
    const suffix = /^(.+?)((?:[~^]\d*)+)$/.exec(rev);
    if (suffix && !(await this.resolveBase(rev, hidden))) {
      let cur = await this.resolveBase(suffix[1], hidden);
      for (const m of suffix[2].matchAll(/([~^])(\d*)/g)) {
        if (!cur) return null;
        const n = m[2] === "" ? 1 : parseInt(m[2], 10);
        if (m[1] === "~") {
          for (let i = 0; i < n && cur; i++) cur = (await this.commitInfo(cur))?.parents[0] ?? null;
        } else if (n > 0) cur = (await this.commitInfo(cur))?.parents[n - 1] ?? null;
      }
      return cur;
    }
    return this.resolveBase(rev, hidden);
  }

  private async resolveBase(rev: string, hidden: string[]): Promise<string | null> {
    const candidates: string[] = [];
    if (rev === "HEAD" || rev === "") candidates.push(this.headTarget());
    else if (rev.startsWith("refs/")) candidates.push(rev);
    else candidates.push("refs/heads/" + rev, "refs/tags/" + rev);
    for (const ref of candidates) {
      if (hidden.length && matchesAny(ref, hidden)) continue;
      const oid = this.getRef(ref);
      if (oid) {
        const p = await this.peel(oid);
        return p.type === "commit" ? p.oid : null;
      }
    }
    let found: string | null = null;
    if (isOid(rev)) found = this.objectMeta(rev)?.type === "commit" ? rev : null;
    else if (/^[0-9a-f]{4,39}$/.test(rev)) {
      const r = this.sql.exec("SELECT oid FROM commits WHERE oid >= ? AND oid < ? LIMIT 2", rev, rev + "g").toArray();
      if (r.length === 1) found = r[0].oid as string;
    }
    if (found && hidden.length) {
      // commits must be reachable from a ref the caller may see
      for (const r of this.visibleRefs(hidden)) {
        const p = await this.peel(r.oid);
        if (p.type === "commit" && (await this.isAncestor(found, p.oid))) return found;
      }
      return null;
    }
    return found;
  }

  // ---------------------------------------------------------------- object enumeration
  async markTreeUninteresting(tree: string, set: Set<string>) {
    if (set.has(tree)) return;
    set.add(tree);
    const stack = [tree];
    while (stack.length) {
      const t = stack.pop()!;
      const o = await this.getObject(t);
      if (!o) continue;
      for (const e of parseTree(o.data)) {
        if (isSubmoduleMode(e.mode)) continue;
        if (set.has(e.oid)) continue;
        set.add(e.oid);
        if (isTreeMode(e.mode)) stack.push(e.oid);
      }
    }
  }

  /**
   * Compute the objects needed by a client that wants `wants` and has `haves`.
   */
  async enumerateObjects(opts: {
    wants: string[];
    haves: string[];
    depth?: number;
    deepenSince?: number;
    deepenNot?: string[];
    clientShallow?: Set<string>;
    includeTag?: boolean;
    filterBlobs?: boolean;
    verifyOnly?: boolean;
    deepenRelative?: boolean;
    hidden?: string[];
  }): Promise<{ objects: { oid: string; type: ObjType }[]; shallow: string[]; unshallow: string[] }> {
    if (opts.depth || opts.deepenSince || opts.deepenNot?.length) return this.enumerateShallow(opts);
    const out: { oid: string; type: ObjType }[] = [];
    const added = new Set<string>();
    const add = (oid: string, type: ObjType) => {
      if (added.has(oid)) return false;
      added.add(oid);
      out.push({ oid, type });
      return true;
    };
    const clientShallow = opts.clientShallow ?? new Set<string>();

    // Resolve wants; tags are included and peeled.
    const wantCommits: string[] = [];
    const extraTrees: string[] = [];
    const extraBlobs: string[] = [];
    for (const w of opts.wants) {
      let cur = w;
      for (let i = 0; i < 10; i++) {
        const m = this.objectMeta(cur);
        if (!m) throw new GitError("missing object " + cur);
        if (m.type === "tag") {
          add(cur, "tag");
          cur = parseTag(await this.getTyped(cur, "tag")).object;
          continue;
        }
        if (m.type === "commit") wantCommits.push(cur);
        else if (m.type === "tree") extraTrees.push(cur);
        else extraBlobs.push(cur);
        break;
      }
    }

    // Commit walk (newest first), propagating UNINTERESTING from haves.
    const UNINT = 1;
    const flags = new Map<string, number>();
    const depthOf = new Map<string, number>();
    const heap = new MaxHeap<string>();
    const queuedInteresting = new Set<string>();
    const qpush = async (oid: string, unint: boolean, depth: number) => {
      const info = await this.commitInfo(oid);
      if (!info) {
        // receive-pack connectivity check: new history must be complete (no shallow or broken pushes)
        if (opts.verifyOnly && !unint) throw new GitError("missing object " + oid);
        return;
      }
      const f = flags.get(oid);
      if (f !== undefined) {
        if (unint && !(f & UNINT)) {
          flags.set(oid, f | UNINT);
          queuedInteresting.delete(oid);
        }
        return;
      }
      flags.set(oid, unint ? UNINT : 0);
      depthOf.set(oid, depth);
      heap.push(info.time, oid);
      if (!unint) queuedInteresting.add(oid);
    };
    for (const h of opts.haves) if (this.objectMeta(h)?.type === "commit") await qpush(h, true, 0);
    for (const w of wantCommits) await qpush(w, false, 1);

    const included: string[] = [];
    const shallow: string[] = [];
    const boundary = new Set<string>();
    const popped = new Set<string>();
    while (heap.size && queuedInteresting.size > 0) {
      const oid = heap.pop()!;
      if (popped.has(oid)) continue;
      popped.add(oid);
      queuedInteresting.delete(oid);
      const f = flags.get(oid)!;
      const unint = !!(f & UNINT);
      const info = (await this.commitInfo(oid))!;
      if (unint) {
        if (clientShallow.has(oid)) continue;
        for (const p of info.parents) await qpush(p, true, 0);
        continue;
      }
      included.push(oid);
      const d = depthOf.get(oid) ?? 1;
      let stop = false;
      if (opts.depth && d >= opts.depth) stop = true;
      if (opts.deepenSince && info.time < opts.deepenSince) stop = true;
      if (stop) {
        if (info.parents.length) shallow.push(oid);
        continue;
      }
      for (const p of info.parents) {
        if (opts.deepenNot?.includes(p)) {
          if (!shallow.includes(oid)) shallow.push(oid);
          continue;
        }
        const pf = flags.get(p);
        if (pf !== undefined && pf & UNINT) {
          boundary.add(p);
          continue;
        }
        await qpush(p, false, d + 1);
      }
    }
    // commits that were popped as interesting but later marked uninteresting are dropped
    const finalCommits = included.filter((c) => !(flags.get(c)! & UNINT));
    for (const c of included) {
      if (flags.get(c)! & UNINT) continue;
      const info = (await this.commitInfo(c))!;
      for (const p of info.parents) if (flags.has(p) && flags.get(p)! & UNINT) boundary.add(p);
    }

    // Edge: mark objects reachable from boundary commits' trees as uninteresting
    const uninteresting = new Set<string>();
    if (opts.haves.length) {
      for (const b of boundary) {
        const info = await this.commitInfo(b);
        if (info) await this.markTreeUninteresting(info.tree, uninteresting);
      }
    }

    for (const c of finalCommits) {
      add(c, "commit");
      const info = (await this.commitInfo(c))!;
      await this.addTreeObjects(info.tree, uninteresting, added, out, !!opts.filterBlobs);
    }
    for (const t of extraTrees) await this.addTreeObjects(t, uninteresting, added, out, !!opts.filterBlobs);
    for (const b of extraBlobs) add(b, "blob");

    if (opts.includeTag) await this.addIncludedTags(opts.hidden ?? [], added, out);

    const unshallow: string[] = [];
    if (clientShallow.size) {
      const sent = new Set(finalCommits);
      for (const s of clientShallow) {
        const info = await this.commitInfo(s);
        if (info && info.parents.some((p) => sent.has(p))) unshallow.push(s);
      }
    }
    return { objects: out, shallow, unshallow };
  }

  /** Enumeration for shallow/deepen requests. */
  private async enumerateShallow(opts: {
    wants: string[];
    haves: string[];
    depth?: number;
    deepenSince?: number;
    deepenNot?: string[];
    clientShallow?: Set<string>;
    includeTag?: boolean;
    filterBlobs?: boolean;
    deepenRelative?: boolean;
    hidden?: string[];
  }) {
    const clientShallow = opts.clientShallow ?? new Set<string>();
    const out: { oid: string; type: ObjType }[] = [];
    const added = new Set<string>();
    const wantCommits: string[] = [];
    for (const w of opts.wants) {
      const p = await this.peel(w);
      let cur = w;
      while (this.objectMeta(cur)?.type === "tag") {
        if (!added.has(cur)) {
          added.add(cur);
          out.push({ oid: cur, type: "tag" });
        }
        cur = parseTag(await this.getTyped(cur, "tag")).object;
      }
      if (p.type === "commit") wantCommits.push(p.oid);
    }
    // commits excluded by deepen-not
    const excluded = new Set<string>();
    for (const x of opts.deepenNot ?? []) {
      const st = [x];
      while (st.length) {
        const c = st.pop()!;
        if (excluded.has(c)) continue;
        excluded.add(c);
        const info = await this.commitInfo(c);
        if (info) st.push(...info.parents);
      }
    }
    // breadth-first depth walk
    const depthOf = new Map<string, number>();
    const shallow = new Set<string>();
    let frontier: string[] = [];
    // --deepen=N counts from the client's current boundary (only the part the wants can reach), not from the wants
    const relative = !!opts.deepenRelative && !!opts.depth;
    if (relative) {
      for (const s of clientShallow) {
        if (!(await this.commitInfo(s))) continue;
        for (const w of wantCommits) if (await this.isAncestor(s, w)) {
          depthOf.set(s, 0);
          frontier.push(s);
          break;
        }
      }
    } else {
      for (const w of wantCommits) if (!depthOf.has(w)) {
        depthOf.set(w, 1);
        frontier.push(w);
      }
    }
    const limit = opts.depth ?? Infinity;
    const D = new Set<string>(frontier);
    while (frontier.length) {
      const next: string[] = [];
      for (const c of frontier) {
        const d = depthOf.get(c)!;
        const info = (await this.commitInfo(c))!;
        if (!info.parents.length) continue;
        if (d >= limit) {
          shallow.add(c);
          continue;
        }
        let cut = false;
        for (const p of info.parents) {
          if (excluded.has(p)) {
            cut = true;
            continue;
          }
          const pi = await this.commitInfo(p);
          if (!pi) {
            cut = true;
            continue;
          }
          if (opts.deepenSince && pi.time < opts.deepenSince) {
            cut = true;
            continue;
          }
          if (!depthOf.has(p)) {
            depthOf.set(p, d + 1);
            D.add(p);
            next.push(p);
          }
        }
        if (cut) shallow.add(c);
      }
      frontier = next;
    }
    if (relative) {
      // everything the wants reach down to the new boundary
      D.clear();
      const walk = [...wantCommits];
      while (walk.length) {
        const c = walk.pop()!;
        if (D.has(c)) continue;
        const info = await this.commitInfo(c);
        if (!info) continue;
        D.add(c);
        if (!shallow.has(c)) walk.push(...info.parents);
      }
    }
    // what the client already has (not crossing its shallow boundary), restricted to D
    const U = new Set<string>();
    const st = opts.haves.filter((h) => this.objectMeta(h)?.type === "commit");
    const seen = new Set<string>();
    while (st.length) {
      const c = st.pop()!;
      if (seen.has(c)) continue;
      seen.add(c);
      U.add(c);
      if (clientShallow.has(c)) continue;
      const info = await this.commitInfo(c);
      if (info) for (const p of info.parents) if (D.has(p) || !seen.has(p)) {
        if (D.has(p)) st.push(p);
      }
    }
    for (const s of clientShallow) if (D.has(s)) U.add(s);
    const final = [...D].filter((c) => !U.has(c));
    const unint = new Set<string>();
    if (U.size) {
      for (const c of U) {
        if (!D.has(c) && !clientShallow.has(c)) continue;
        const info = await this.commitInfo(c);
        if (info) await this.markTreeUninteresting(info.tree, unint);
      }
    }
    for (const c of final) {
      if (!added.has(c)) {
        added.add(c);
        out.push({ oid: c, type: "commit" });
      }
      const info = (await this.commitInfo(c))!;
      await this.addTreeObjects(info.tree, unint, added, out, !!opts.filterBlobs);
    }
    const unshallow: string[] = [];
    for (const s of clientShallow) if (D.has(s) && !shallow.has(s)) unshallow.push(s);
    // the client already treats its own shallow commits as shallow
    const newShallow = [...shallow].filter((s) => !clientShallow.has(s) || unshallow.includes(s) === false);
    if (opts.includeTag) await this.addIncludedTags(opts.hidden ?? [], added, out);
    return { objects: out, shallow: newShallow.filter((s) => !clientShallow.has(s)), unshallow };
  }

  /** include-tag: annotated tags (visible ones only) whose target is already in the pack. */
  private async addIncludedTags(hidden: string[], added: Set<string>, out: { oid: string; type: ObjType }[]) {
    for (const r of this.visibleRefs(hidden)) {
      if (!r.name.startsWith("refs/tags/")) continue;
      if (added.has(r.oid)) continue;
      if (this.objectMeta(r.oid)?.type !== "tag") continue;
      const peeled = await this.peel(r.oid);
      if (!added.has(peeled.oid)) continue;
      let cur = r.oid;
      while (this.objectMeta(cur)?.type === "tag" && !added.has(cur)) {
        added.add(cur);
        out.push({ oid: cur, type: "tag" });
        cur = parseTag(await this.getTyped(cur, "tag")).object;
      }
    }
  }

  private async addTreeObjects(tree: string, unint: Set<string>, added: Set<string>, out: { oid: string; type: ObjType }[], filterBlobs: boolean) {
    if (unint.has(tree) || added.has(tree)) return;
    const stack = [tree];
    added.add(tree);
    out.push({ oid: tree, type: "tree" });
    while (stack.length) {
      const t = stack.pop()!;
      const data = await this.getTyped(t, "tree");
      for (const e of parseTree(data)) {
        if (isSubmoduleMode(e.mode)) continue;
        if (unint.has(e.oid) || added.has(e.oid)) continue;
        if (isTreeMode(e.mode)) {
          added.add(e.oid);
          out.push({ oid: e.oid, type: "tree" });
          stack.push(e.oid);
        } else {
          if (filterBlobs) continue;
          if (!this.has(e.oid)) throw new GitError("missing blob " + e.oid);
          added.add(e.oid);
          out.push({ oid: e.oid, type: "blob" });
        }
      }
    }
  }

  // ---------------------------------------------------------------- HTTP (git protocol)
  async fetch(request: Request): Promise<Response> {
    const ctxHeader = request.headers.get("x-habegit-ctx");
    if (!ctxHeader) return new Response("missing context", { status: 400 });
    const gctx = JSON.parse(ctxHeader) as GitCtx;
    if (!this.getMeta("repo_id")) this.setMeta("repo_id", gctx.repoId);
    try {
      return await handleGitRequest(this, request, gctx);
    } catch (e) {
      console.error("git error", e);
      return new Response(String((e as Error).message ?? e), { status: 500 });
    }
  }

  // ---------------------------------------------------------------- RPC for UI / API
  async rpcRefs(hidden: string[]) {
    return ops.refsInfo(this, hidden);
  }
  async rpcInit(defaultBranch: string) {
    if (!this.getMeta("HEAD")) this.setHead("refs/heads/" + defaultBranch);
    return true;
  }
  async rpcSetHead(branch: string) {
    this.setHead("refs/heads/" + branch);
    this.setMeta("HEAD_EXPLICIT", "1");
    return true;
  }
  async rpcResolve(rev: string, hidden: string[]) {
    return this.resolveCommit(rev, hidden);
  }
  async rpcTree(commit: string, path: string) {
    return ops.treeAt(this, commit, path);
  }
  async rpcBlob(commit: string, path: string, maxBytes: number) {
    return ops.blobAt(this, commit, path, maxBytes);
  }
  async rpcBlobStream(commit: string, path: string) {
    return ops.blobStream(this, commit, path);
  }
  async rpcBlobByOid(oid: string, maxBytes: number) {
    return ops.blobByOid(this, oid, maxBytes);
  }
  async rpcLog(commit: string, opts: { path?: string; skip?: number; limit?: number; until?: string }) {
    return ops.log(this, commit, opts);
  }
  async rpcCommit(oid: string) {
    return ops.commitDetail(this, oid);
  }
  async rpcDiff(base: string | null, head: string, opts: { maxFiles?: number; maxBytes?: number; context?: number }) {
    return ops.diffCommits(this, base, head, opts);
  }
  async rpcCompare(base: string, head: string) {
    return ops.compare(this, base, head);
  }
  async rpcMergeBase(a: string, b: string) {
    return this.mergeBase(a, b);
  }
  async rpcMergeCheck(target: string, source: string) {
    return ops.mergeCheck(this, target, source);
  }
  async rpcMerge(args: ops.MergeArgs) {
    return ops.merge(this, args);
  }
  async rpcCommitFiles(args: ops.CommitFilesArgs) {
    return ops.commitFiles(this, args);
  }
  async rpcUpdateRef(ref: string, oldOid: string, newOid: string) {
    if (newOid !== "0".repeat(40) && !this.has(newOid)) throw new GitError("unknown object " + newOid);
    const r = this.applyRefUpdates([{ ref, old: oldOid, new: newOid }], true);
    const err = r.get(ref);
    if (err) throw new GitError(err);
    return true;
  }
  async rpcIsAncestor(a: string, b: string) {
    return this.isAncestor(a, b);
  }
  async rpcCommitsBetween(base: string | null, head: string, limit: number) {
    const b = base ? (isOid(base) ? base : await this.resolveCommit(base)) : null;
    const h = isOid(head) ? head : await this.resolveCommit(head);
    if (!h || !(await this.commitInfo(h))) return [];
    const list = await ops.commitsBetween(this, b && (await this.commitInfo(b)) ? b : null, h, limit);
    const out = [];
    for (const oid of list) {
      const c = await this.readCommit(oid);
      out.push({ oid, summary: c.message.split("\n", 1)[0], message: c.message, author: c.author });
    }
    return out;
  }
  async onPushed(ctx: GitCtx, updates: { ref: string; old: string; new: string }[], pushOptions: string[]): Promise<string | null> {
    try {
      const { afterPush } = await import("../lib/events");
      return await afterPush(this.env, (p) => this.ctx.waitUntil(p), ctx, updates, pushOptions);
    } catch (e) {
      console.error("afterPush failed", e);
      return null;
    }
  }
  async rpcTreeLastCommits(commit: string, path: string) {
    return ops.treeLastCommits(this, commit, path);
  }
  async rpcStats() {
    return ops.stats(this);
  }
  async rpcSearch(commit: string, query: string, limit: number) {
    return ops.searchCode(this, commit, query, limit);
  }
  async rpcFileList(commit: string) {
    return ops.fileList(this, commit);
  }
  async rpcImport(url: string, auth: string | null) {
    return ops.importFromRemote(this, url, auth);
  }
  async rpcPushMirror(url: string, auth: string | null, hidden: string[]) {
    return ops.pushMirror(this, url, auth, hidden);
  }
  async rpcArchive(commit: string, prefix: string): Promise<ReadableStream<Uint8Array>> {
    return ops.archive(this, commit, prefix);
  }
  private lfsVisible: { key: string; oids: Set<string> } | null = null;
  /** Which of these LFS files are referenced from history reachable by refs that are not hidden? */
  async rpcLfsVisible(hidden: string[], oids: string[]): Promise<string[]> {
    const refs = this.visibleRefs(hidden);
    const key = refs.map((r) => r.name + " " + r.oid).join("\n");
    if (this.lfsVisible?.key !== key) {
      const found = new Set<string>();
      const { objects } = await this.enumerateObjects({ wants: [...new Set(refs.map((r) => r.oid))], haves: [] });
      for (const o of objects) {
        if (o.type !== "blob" || (this.objectMeta(o.oid)?.size ?? 0) > 1024) continue;
        const p = parseLfsPointer(new TextDecoder().decode(await this.getTyped(o.oid, "blob")));
        if (p) found.add(p.oid);
      }
      this.lfsVisible = { key, oids: found };
    }
    return oids.filter((o) => this.lfsVisible!.oids.has(o));
  }
  async rpcDestroy() {
    // delete R2 objects then wipe storage
    const prefix = `objects/${this.ctx.id.toString()}/`;
    let cursor: string | undefined;
    do {
      const list = await this.env.BLOBS.list({ prefix, cursor });
      if (list.objects.length) await this.env.BLOBS.delete(list.objects.map((o) => o.key));
      cursor = list.truncated ? list.cursor : undefined;
    } while (cursor);
    await this.ctx.storage.deleteAll();
    return true;
  }
}

export class GitError extends Error {}
