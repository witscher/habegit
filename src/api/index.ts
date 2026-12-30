import { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import { principal, loadRepo, waitUntil, checkCsrf } from "../lib/ctx";
import { AuthError, atLeast, canUseToken, tokenAllowsRepo, readableRepoIds, TOKEN_PREFIX } from "../lib/auth";
import { listReposForUser, getUserByName, getRepoById, type Repo, type Issue, type MergeRequest, now, parseJsonArray, logActivity } from "../lib/db";
import * as S from "../lib/services";
import { HttpError, repoStub, personFor } from "../lib/services";
import { randomToken, sha256Hex, uuid, encrypt } from "../lib/crypto";
import { matchesAny } from "../git/util";
import { createToken } from "../lib/tokens";
import { parseLfsPointer, serveLfs } from "../lib/lfs";
import { registerDeviceApi } from "./device";

export { createToken };

export const api = new Hono<AppEnv>();

api.onError((err, c) => {
  if (err instanceof HttpError || err instanceof AuthError) return c.json({ error: err.message }, err.status as 400);
  console.error("api error", err);
  return c.json({ error: (err as Error).message || "internal error" }, 500);
});

api.use("*", async (c, next) => {
  const p = await principal(c);
  // device sign-in endpoints never use cookies or the caller's identity → no CSRF exposure
  if (!c.req.path.startsWith("/api/v1/auth/")) checkCsrf(c, p);
  await next();
});

registerDeviceApi(api);

type Kind = "string" | "number" | "boolean" | "string[]" | "object[]";

/**
 * A JSON object whose listed fields have the given types; anything else is answered with 400.
 * null means "not given", except for fields marked with "?" (null clears them).
 */
function checked(o: unknown, kinds: Record<string, Kind | `${Kind}?`>, where = ""): Record<string, unknown> {
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new HttpError(400, `${where || "the JSON body"} must be an object`);
  const b = { ...o } as Record<string, unknown>;
  for (const [k, spec] of Object.entries(kinds)) {
    const v = b[k];
    const kind = spec.replace("?", "") as Kind;
    if (v === undefined) continue;
    if (v === null) {
      if (!spec.endsWith("?")) delete b[k];
      continue;
    }
    let ok: boolean;
    if (kind === "string") {
      ok = typeof v === "string" || typeof v === "number";
      if (typeof v === "number") b[k] = String(v);
    } else if (kind === "number") {
      if (v === "" && spec.endsWith("?")) b[k] = null;
      else if (typeof v === "string" && v.trim()) b[k] = Number(v);
      ok = b[k] === null || (typeof b[k] === "number" && Number.isFinite(b[k]));
    } else if (kind === "boolean") ok = typeof v === "boolean";
    else ok = Array.isArray(v) && v.every((x) => (kind === "string[]" ? typeof x === "string" : typeof x === "object" && x !== null && !Array.isArray(x)));
    if (!ok) throw new HttpError(400, `${where}${where ? "." : ""}${k} must be ${{ string: "a string", number: "a number", boolean: "true or false", "string[]": "a list of strings", "object[]": "a list of objects" }[kind]}`);
  }
  return b;
}

async function body<T = Record<string, unknown>>(c: C, kinds: Record<string, Kind | `${Kind}?`>): Promise<T> {
  let o: unknown;
  try {
    o = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
  return checked(o, kinds) as T;
}

const STATUS_KEYS = S.STATUSES.map((s) => s.key);

/** One of a fixed set of values; anything else is answered with 400 instead of being ignored. */
function oneOf<T extends string>(name: string, v: unknown, allowed: readonly T[]): T {
  if (!(allowed as readonly unknown[]).includes(v)) throw new HttpError(400, `${name} must be one of: ${allowed.join(", ")}`);
  return v as T;
}

/** The same for the query string, where an empty value means "not given". */
function queryOneOf<T extends string>(c: C, name: string, allowed: readonly T[]): T | undefined {
  const v = c.req.query(name);
  return v ? oneOf(name, v, allowed) : undefined;
}

/** A whole number from the query string. */
function queryInt(c: C, name: string): number | undefined {
  const v = c.req.query(name);
  if (!v) return undefined;
  if (!/^\d{1,15}$/.test(v)) throw new HttpError(400, `${name} must be a non-negative whole number`);
  return parseInt(v, 10);
}

async function requireUser(c: C, scope: "read" | "write" | "admin" = "read") {
  const p = await principal(c);
  if (!p.user) throw new HttpError(401, "authentication required");
  if (!canUseToken(p, scope)) throw new HttpError(403, `token scope '${p.tokenScope}' is insufficient (needs ${scope})`);
  return p.user;
}

/** Account-wide actions (tokens): not allowed for tokens limited to some repositories. */
async function requireAccountUser(c: C, scope: "read" | "write" | "admin") {
  const u = await requireUser(c, scope);
  const p = await principal(c);
  if (p.via === "token" && p.tokenRepoIds) throw new HttpError(403, "this token is limited to specific repositories and cannot manage account tokens");
  return u;
}

/** Repositories the caller may see, honouring a token's repository limit. */
async function visibleRepos(c: C) {
  const p = await principal(c);
  return (await listReposForUser(c.env, p.user, {})).filter((r) => tokenAllowsRepo(p, r));
}

/** canRead: private branch patterns are only shown to people who can read the repository. */
export function repoJson(env: { PUBLIC_URL: string }, r: Repo, canRead = true) {
  return {
    id: r.id,
    owner: r.owner,
    name: r.name,
    full_name: `${r.owner}/${r.name}`,
    description: r.description,
    visibility: r.visibility,
    default_branch: r.default_branch,
    private_branches: canRead ? parseJsonArray(r.private_branches) : [],
    archived: !!r.archived,
    lfs: !!r.lfs_enabled,
    clone_url: `${env.PUBLIC_URL}/git/${r.owner}/${r.name}.git`,
    web_url: `${env.PUBLIC_URL}/${r.owner}/${r.name}`,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    pushed_at: iso(r.pushed_at),
    import_status: r.import_status,
  };
}

const iso = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString() : null);

export function issueJson(i: Issue) {
  return {
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    state_reason: i.state_reason,
    status: i.status,
    priority: i.priority,
    labels: (i.labels ?? []).map((l) => l.name),
    author: i.author_name ?? null,
    assignee: i.assignee_name ?? null,
    milestone: i.milestone_id ? { id: i.milestone_id, title: i.milestone_title } : null,
    start_date: i.start_date,
    due_date: i.due_date,
    estimate: i.estimate,
    comments: i.comment_count ?? 0,
    repository: i.repo_owner ? `${i.repo_owner}/${i.repo_name}` : undefined,
    created_at: iso(i.created_at),
    updated_at: iso(i.updated_at),
    closed_at: iso(i.closed_at),
  };
}

export function mrJson(m: MergeRequest) {
  return {
    number: m.number,
    title: m.title,
    body: m.body,
    state: m.state,
    draft: !!m.draft,
    source_branch: m.source_branch,
    target_branch: m.target_branch,
    head: m.head_oid,
    author: m.author_name ?? null,
    merged_by: m.merged_by_name ?? null,
    merge_commit: m.merge_commit,
    comments: m.comment_count ?? 0,
    created_at: iso(m.created_at),
    updated_at: iso(m.updated_at),
    merged_at: iso(m.merged_at),
    closed_at: iso(m.closed_at),
  };
}

// ------------------------------------------------------------------ user & tokens
api.get("/user", async (c) => {
  const u = await requireUser(c);
  const p = await principal(c);
  return c.json({ id: u.id, username: u.username, email: u.email, display_name: u.display_name, is_admin: !!u.is_admin, auth: p.via, token_scope: p.tokenScope ?? null, token_id: p.tokenId ?? null });
});

// revoke the token used for this request (habegit logout) — works with any scope
api.delete("/user/token", async (c) => {
  const p = await principal(c);
  if (p.via !== "token" || !p.tokenId) throw new HttpError(400, "this request was not authenticated with a token");
  await c.env.DB.prepare("DELETE FROM tokens WHERE id = ?").bind(p.tokenId).run();
  return c.body(null, 204);
});

api.get("/user/tokens", async (c) => {
  const u = await requireAccountUser(c, "admin");
  const r = await c.env.DB.prepare("SELECT id, name, prefix, scope, repo_ids, created_at, last_used_at, expires_at, source FROM tokens WHERE user_id = ? ORDER BY created_at DESC").bind(u.id).all();
  return c.json(r.results);
});

api.post("/user/tokens", async (c) => {
  const u = await requireAccountUser(c, "admin");
  const b = await body<{ name: string; scope?: string; expires_days?: number; repos?: string[] }>(c, { name: "string", scope: "string", expires_days: "number", repos: "string[]" });
  if (b.expires_days !== undefined && b.expires_days <= 0) throw new HttpError(400, "expires_days must be greater than 0");
  const repoIds: string[] = [];
  for (const full of b.repos ?? []) {
    const [o, n] = full.split("/");
    const rc = await loadRepo(c, o, n ?? "", "read");
    repoIds.push(rc.repo.id);
  }
  const t = await createToken(c, u.id, b.name ?? "", b.scope ?? "write", b.expires_days ?? null, repoIds);
  return c.json(t, 201);
});

api.delete("/user/tokens/:id", async (c) => {
  const u = await requireAccountUser(c, "admin");
  await c.env.DB.prepare("DELETE FROM tokens WHERE id = ? AND user_id = ?").bind(c.req.param("id"), u.id).run();
  return c.body(null, 204);
});

api.get("/users", async (c) => {
  await requireUser(c);
  const r = await c.env.DB.prepare("SELECT username, display_name FROM users WHERE is_service = 0 ORDER BY username").all();
  return c.json(r.results);
});

// ------------------------------------------------------------------ repos
api.get("/repos", async (c) => {
  const p = await principal(c);
  const q = c.req.query("q");
  const owner = c.req.query("owner");
  const ownerUser = owner ? await getUserByName(c.env, owner) : null;
  if (owner && !ownerUser) return c.json([]);
  let repos = await listReposForUser(c.env, p.user, { q, ownerId: ownerUser?.id });
  repos = repos.filter((r) => tokenAllowsRepo(p, r));
  const readable = await readableRepoIds(c.env, p, repos);
  return c.json(repos.map((r) => repoJson(c.env, r, readable.has(r.id))));
});

api.post("/repos", async (c) => {
  const u = await requireUser(c, "write");
  const b = await body<{ name: string; description?: string; visibility?: "public" | "private"; default_branch?: string; readme?: boolean; private_branches?: string[] }>(c, { name: "string", description: "string", visibility: "string", default_branch: "string", readme: "boolean", private_branches: "string[]" });
  const repo = await S.createRepo(c.env, u, { name: b.name, description: b.description, visibility: b.visibility === "public" ? "public" : "private", defaultBranch: b.default_branch, readme: b.readme, privateBranches: b.private_branches });
  return c.json(repoJson(c.env, repo), 201);
});

api.post("/repos/import", async (c) => {
  const u = await requireUser(c, "write");
  const b = await body<{ url: string; name?: string; token?: string; visibility?: "public" | "private"; issues?: boolean; description?: string }>(c, { url: "string", name: "string", token: "string", visibility: "string", issues: "boolean", description: "string" });
  if (!S.validRemoteUrl(b.url ?? "")) throw new HttpError(400, "url must be an https git URL");
  const name = b.name || b.url.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
  const repo = await S.createRepo(c.env, u, { name, description: b.description, visibility: b.visibility === "public" ? "public" : "private" });
  await c.env.DB.prepare("UPDATE repos SET import_status = 'queued' WHERE id = ?").bind(repo.id).run();
  S.emit(c.env, waitUntil(c), { kind: "import", repoId: repo.id, actorId: u.id, url: b.url, auth: b.token ? await encrypt(c.env.ENCRYPTION_KEY, b.token) : null, issues: !!b.issues });
  return c.json(repoJson(c.env, { ...repo, import_status: "queued" }), 202);
});

api.get("/repos/:o/:r", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const refs = await repoStub(c.env, rc.repo).rpcRefs(rc.hidden);
  return c.json({ ...repoJson(c.env, rc.repo, atLeast(rc.level, "read")), permission: rc.level, empty: refs.empty, branches: refs.branches.length, tags: refs.tags.length });
});

api.patch("/repos/:o/:r", async (c) => {
  await requireUser(c, "admin");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "admin");
  const b = await body<{ description?: string; visibility?: string; default_branch?: string; private_branches?: string[]; archived?: boolean; lfs?: boolean }>(c, { description: "string", visibility: "string", default_branch: "string", private_branches: "string[]", archived: "boolean", lfs: "boolean" });
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (b.description !== undefined) sets.push("description = ?"), binds.push(b.description);
  if (b.visibility === "public" || b.visibility === "private") sets.push("visibility = ?"), binds.push(b.visibility);
  if (b.private_branches) sets.push("private_branches = ?"), binds.push(JSON.stringify(b.private_branches));
  if (b.archived !== undefined) sets.push("archived = ?"), binds.push(b.archived ? 1 : 0);
  if (b.lfs !== undefined) sets.push("lfs_enabled = ?"), binds.push(b.lfs ? 1 : 0);
  if (b.default_branch) {
    const ok = await repoStub(c.env, rc.repo).rpcResolve("refs/heads/" + b.default_branch, []);
    if (!ok) throw new HttpError(400, "branch does not exist");
    await repoStub(c.env, rc.repo).rpcSetHead(b.default_branch);
    sets.push("default_branch = ?"), binds.push(b.default_branch);
  }
  if (sets.length) await c.env.DB.prepare(`UPDATE repos SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).bind(...binds, now(), rc.repo.id).run();
  const rc2 = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  return c.json(repoJson(c.env, rc2.repo));
});

api.delete("/repos/:o/:r", async (c) => {
  await requireUser(c, "admin");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "admin");
  await S.deleteRepo(c.env, rc.repo);
  return c.body(null, 204);
});

// ------------------------------------------------------------------ code
api.get("/repos/:o/:r/branches", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const refs = await repoStub(c.env, rc.repo).rpcRefs(rc.hidden);
  const priv = parseJsonArray(rc.repo.private_branches);
  return c.json(refs.branches.map((b) => ({ ...b, default: b.name === rc.repo.default_branch, private: matchesAny("refs/heads/" + b.name, priv) })));
});

api.post("/repos/:o/:r/branches", async (c) => {
  await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ name: string; from?: string }>(c, { name: "string", from: "string" });
  await S.assertDirectCommit(c.env, rc.repo, rc.level, String(b.name ?? ""));
  const stub = repoStub(c.env, rc.repo);
  const from = await stub.rpcResolve(b.from || rc.repo.default_branch, rc.hidden);
  if (!from) throw new HttpError(400, "start point not found");
  try {
    await stub.rpcUpdateRef("refs/heads/" + b.name, "0".repeat(40), from);
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  S.emit(c.env, waitUntil(c), { kind: "push", repoId: rc.repo.id, actorId: rc.p.user!.id, updates: [{ ref: "refs/heads/" + b.name, old: "0".repeat(40), new: from }] });
  return c.json({ name: b.name, oid: from }, 201);
});

api.delete("/repos/:o/:r/branches/*", async (c) => {
  await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  // everything after /repos/<owner>/<repo>/branches/ (the branch name may contain "/branches/" itself)
  let name: string;
  try {
    name = decodeURIComponent(c.req.path.slice(c.req.path.indexOf("/repos/")).split("/").slice(5).join("/"));
  } catch {
    throw new HttpError(400, "malformed branch name");
  }
  if (name === rc.repo.default_branch) throw new HttpError(400, "cannot delete the default branch");
  const stub = repoStub(c.env, rc.repo);
  const cur = await stub.rpcResolve("refs/heads/" + name, []);
  if (!cur) throw new HttpError(404, "branch not found");
  const rules = await import("../lib/db").then((m) => m.getBranchRules(c.env, rc.repo.id));
  const { matchesAny } = await import("../git/util");
  const rule = rules.find((r) => matchesAny("refs/heads/" + name, [r.pattern]));
  if (rule && !rule.allow_delete) throw new HttpError(403, "branch is protected");
  try {
    await stub.rpcUpdateRef("refs/heads/" + name, cur, "0".repeat(40));
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  S.emit(c.env, waitUntil(c), { kind: "push", repoId: rc.repo.id, actorId: rc.p.user!.id, updates: [{ ref: "refs/heads/" + name, old: cur, new: "0".repeat(40) }] });
  return c.body(null, 204);
});

api.get("/repos/:o/:r/tags", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  return c.json((await repoStub(c.env, rc.repo).rpcRefs(rc.hidden)).tags);
});

async function resolveRef(c: C, rc: { repo: Repo; hidden: string[] }, ref?: string) {
  const oid = await repoStub(c.env, rc.repo).rpcResolve(ref || rc.repo.default_branch, rc.hidden);
  if (!oid) throw new HttpError(404, `ref '${ref || rc.repo.default_branch}' not found`);
  return oid;
}

api.get("/repos/:o/:r/tree", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const oid = await resolveRef(c, rc, c.req.query("ref"));
  const path = (c.req.query("path") ?? "").replace(/^\/+|\/+$/g, "");
  if (c.req.query("recursive")) return c.json({ commit: oid, files: await repoStub(c.env, rc.repo).rpcFileList(oid) });
  const t = await repoStub(c.env, rc.repo).rpcTree(oid, path);
  if (!t) throw new HttpError(404, "path not found");
  return c.json({ commit: oid, path, ...t });
});

api.get("/repos/:o/:r/contents", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const oid = await resolveRef(c, rc, c.req.query("ref"));
  const path = (c.req.query("path") ?? "").replace(/^\/+/, "");
  if (c.req.query("raw")) {
    const s = await repoStub(c.env, rc.repo).rpcBlobStream(oid, path);
    if (!s) throw new HttpError(404, "file not found");
    if (s.lfs) {
      await s.body.cancel();
      const r = await serveLfs(c.env, rc.repo.id, s.lfs.oid, c.req.raw, { "x-content-type-options": "nosniff" });
      if (!r) throw new HttpError(404, "the Git LFS file was never uploaded to habeGit");
      return r;
    }
    return new Response(s.body.pipeThrough(new FixedLengthStream(s.size)), { headers: { "content-type": s.binary ? "application/octet-stream" : "text/plain; charset=utf-8" } });
  }
  const b = await repoStub(c.env, rc.repo).rpcBlob(oid, path, 5_000_000);
  if (!b) throw new HttpError(404, "file not found");
  const lfs = b.binary ? null : parseLfsPointer(b.text);
  let content: string;
  let encoding: "utf-8" | "base64";
  // text in another encoding is sent as bytes too: decoding it as UTF-8 would lose characters
  if (b.binary || !b.utf8) {
    let s = "";
    for (const x of b.data) s += String.fromCharCode(x);
    content = btoa(s);
    encoding = "base64";
  } else {
    content = b.mode === "160000" ? b.text! : new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(b.data);
    encoding = "utf-8";
  }
  return c.json({ commit: oid, path, oid: b.oid, size: b.size, truncated: b.truncated, encoding, content, ...(lfs ? { lfs } : {}) });
});

api.put("/repos/:o/:r/contents", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ branch?: string; message: string; files: { path: string; content?: string; base64?: string; delete?: boolean; from_path?: string; executable?: boolean }[]; expected_head?: string; create_branch_from?: string }>(c, { branch: "string", message: "string", files: "object[]", expected_head: "string", create_branch_from: "string" });
  b.files = (b.files ?? []).map((f, i) => checked(f, { path: "string", content: "string", base64: "string", delete: "boolean", from_path: "string", executable: "boolean" }, `files[${i}]`) as typeof f);
  if (!b.files.length || b.files.some((f) => !f.path)) throw new HttpError(400, "files must list at least one file, each with a path");
  const branch = b.branch || rc.repo.default_branch;
  await S.assertDirectCommit(c.env, rc.repo, rc.level, branch);
  const stub = repoStub(c.env, rc.repo);
  const current = await stub.rpcResolve("refs/heads/" + branch, []);
  let start: string | undefined;
  if (!current) {
    start = (await stub.rpcResolve(b.create_branch_from || rc.repo.default_branch, rc.hidden)) ?? undefined;
    if (b.create_branch_from && !start) throw new HttpError(400, "create_branch_from not found");
  }
  try {
    const r = await stub.rpcCommitFiles({
      branch,
      expectedOid: b.expected_head ?? current,
      startFrom: start,
      changes: b.files.map((f) => ({ path: f.path, content: f.content, base64: f.base64, delete: f.delete, fromPath: f.from_path, executable: f.executable })),
      message: b.message || "Update files",
      author: personFor(u),
    });
    S.emit(c.env, waitUntil(c), { kind: "push", repoId: rc.repo.id, actorId: u.id, updates: [{ ref: "refs/heads/" + branch, old: current ?? "0".repeat(40), new: r.oid }] });
    return c.json({ commit: r.oid, branch }, 201);
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
});

api.get("/repos/:o/:r/commits", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const oid = await resolveRef(c, rc, c.req.query("ref"));
  const r = await repoStub(c.env, rc.repo).rpcLog(oid, { path: c.req.query("path"), skip: queryInt(c, "skip") ?? 0, limit: queryInt(c, "limit") ?? 30 });
  return c.json({ commits: r.entries.map((e) => ({ oid: e.oid, summary: e.summary, message: e.message, author: e.author, committer: e.committer, parents: e.parents })), has_more: r.hasMore });
});

api.get("/repos/:o/:r/commits/:oid", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const oid = await resolveRef(c, rc, c.req.param("oid"));
  const stub = repoStub(c.env, rc.repo);
  const commit = await stub.rpcCommit(oid);
  const diff = await stub.rpcDiff(commit.parents[0] ?? null, oid, { maxBytes: 1_000_000 });
  return c.json({ commit, diff: c.req.query("patch") === "0" ? undefined : diff });
});

api.get("/repos/:o/:r/compare", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const base = await resolveRef(c, rc, c.req.query("base"));
  const head = await resolveRef(c, rc, c.req.query("head"));
  const stub = repoStub(c.env, rc.repo);
  const cmp = await stub.rpcCompare(base, head);
  const diff = await stub.rpcDiff(cmp.mergeBase, head, { maxBytes: 1_000_000 });
  return c.json({ ...cmp, diff });
});

api.get("/repos/:o/:r/tree-commits", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const oid = await resolveRef(c, rc, c.req.query("ref"));
  const r = await repoStub(c.env, rc.repo).rpcTreeLastCommits(oid, (c.req.query("path") ?? "").replace(/^\/+|\/+$/g, ""));
  return c.json(r, 200, { "cache-control": "private, max-age=300" });
});

api.post("/markdown", async (c) => {
  const b = await body<{ text: string; repo?: string }>(c, { text: "string", repo: "string" });
  const { renderMarkdown } = await import("../ui/markdown");
  return c.json({ html: renderMarkdown(String(b.text ?? "").slice(0, 200000), b.repo ? { repoBase: "/" + b.repo } : {}) });
});

api.get("/repos/:o/:r/search", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const oid = await resolveRef(c, rc, c.req.query("ref"));
  const q = c.req.query("q") ?? "";
  if (q.length < 2) throw new HttpError(400, "query too short");
  return c.json(await repoStub(c.env, rc.repo).rpcSearch(oid, q, 100));
});

// ------------------------------------------------------------------ issues
function issueFilter(c: C): S.IssueFilter {
  const q = c.req.query();
  return {
    state: queryOneOf(c, "state", ["open", "closed", "all"]) ?? "open",
    label: q.label,
    milestoneId: q.milestone === "none" ? "none" : queryInt(c, "milestone"),
    assignee: q.assignee,
    author: q.author,
    status: queryOneOf(c, "status", STATUS_KEYS),
    q: q.q,
    sort: q.sort as "created",
    limit: Math.min(queryInt(c, "limit") ?? 50, 200),
    offset: queryInt(c, "offset") ?? 0,
  };
}

api.get("/issues", async (c) => {
  const repos = await visibleRepos(c);
  const r = await S.listIssues(c.env, repos.map((x) => x.id), issueFilter(c));
  return c.json({ total: r.total, issues: r.issues.map(issueJson) });
});

api.get("/repos/:o/:r/issues", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const r = await S.listIssues(c.env, [rc.repo.id], issueFilter(c));
  return c.json({ total: r.total, issues: r.issues.map(issueJson) });
});

const ISSUE_FIELDS = {
  title: "string", body: "string", labels: "string[]", assignee: "string?", milestone: "number?", milestone_id: "number?", status: "string", priority: "string",
  start_date: "string?", due_date: "string?", estimate: "number?", state: "string", state_reason: "string",
} as const;

function issueInput(b: Record<string, unknown>): S.IssueInput {
  const i: S.IssueInput = {};
  if (b.title !== undefined) i.title = String(b.title);
  if (b.body !== undefined) i.body = String(b.body);
  if (Array.isArray(b.labels)) i.labels = b.labels.map(String);
  if (b.assignee !== undefined) i.assignee = b.assignee ? String(b.assignee) : null;
  if (b.milestone !== undefined) i.milestoneId = b.milestone ? Number(b.milestone) : null;
  if (b.milestone_id !== undefined) i.milestoneId = b.milestone_id ? Number(b.milestone_id) : null;
  if (b.status !== undefined) i.status = oneOf("status", b.status, STATUS_KEYS);
  if (b.priority !== undefined) i.priority = oneOf("priority", b.priority, S.PRIORITIES);
  if (b.start_date !== undefined) i.startDate = b.start_date ? String(b.start_date) : null;
  if (b.due_date !== undefined) i.dueDate = b.due_date ? String(b.due_date) : null;
  if (b.estimate !== undefined) i.estimate = b.estimate === null ? null : Number(b.estimate);
  if (b.state !== undefined) i.state = oneOf("state", b.state, ["open", "closed"] as const);
  if (b.state_reason !== undefined) i.stateReason = String(b.state_reason);
  return i;
}

api.post("/repos/:o/:r/issues", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "public");
  const full = issueInput(await body(c, ISSUE_FIELDS));
  // non-collaborators may open issues on public repos but not triage them
  const input = atLeast(rc.level, "write") ? full : { title: full.title, body: full.body };
  const issue = await S.createIssue(c.env, rc.repo, u, input, waitUntil(c));
  return c.json(issueJson(issue), 201);
});

api.get("/repos/:o/:r/issues/:n", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const issue = await S.getIssue(c.env, rc.repo.id, parseInt(c.req.param("n"), 10));
  if (!issue) throw new HttpError(404, "issue not found");
  const comments = await S.listComments(c.env, "issue", issue.id);
  return c.json({
    ...issueJson(issue),
    timeline: comments.map((x) => ({ id: x.id, kind: x.kind, author: x.author_name ?? null, body: x.body, event: x.data ? JSON.parse(x.data) : undefined, created_at: iso(x.created_at) })),
  });
});

api.patch("/repos/:o/:r/issues/:n", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "public");
  const n = parseInt(c.req.param("n"), 10);
  const input = issueInput(await body(c, ISSUE_FIELDS));
  if (!atLeast(rc.level, "write")) {
    // as on the web page: authors may edit, close and reopen their own issue, but not triage it
    const own = await S.getIssue(c.env, rc.repo.id, n);
    if (!own) throw new HttpError(404, "issue not found");
    if (own.author_id !== u.id) throw new HttpError(403, "Write access required");
    if (Object.keys(input).some((k) => !["title", "body", "state", "stateReason"].includes(k))) throw new HttpError(403, "Without write access you can only change title, body, state and state_reason of your own issue");
  }
  const issue = await S.updateIssue(c.env, rc.repo, u, n, input, waitUntil(c));
  return c.json(issueJson(issue));
});

api.post("/repos/:o/:r/issues/:n/move", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ status: string; position?: number }>(c, { status: "string", position: "number" });
  if (b.status !== undefined) oneOf("status", b.status, STATUS_KEYS);
  const issue = await S.moveIssue(c.env, rc.repo, u, parseInt(c.req.param("n"), 10), b.status, b.position ?? Date.now() / 1000, waitUntil(c));
  return c.json(issueJson(issue));
});

api.post("/repos/:o/:r/issues/:n/comments", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "public");
  const issue = await S.getIssue(c.env, rc.repo.id, parseInt(c.req.param("n"), 10));
  if (!issue) throw new HttpError(404, "issue not found");
  const b = await body<{ body: string }>(c, { body: "string" });
  const cm = await S.addComment(c.env, rc.repo, u, "issue", issue, b.body ?? "", waitUntil(c));
  return c.json({ id: cm.id, author: cm.author_name, body: cm.body, created_at: iso(cm.created_at) }, 201);
});

/** The repository a comment lives in, with the caller's access to it (token limits included). */
async function commentRepo(c: C) {
  const id = parseInt(c.req.param("id") ?? "", 10);
  const row = Number.isInteger(id) ? await c.env.DB.prepare("SELECT repo_id FROM comments WHERE id = ?").bind(id).first<{ repo_id: string }>() : null;
  const repo = row ? await getRepoById(c.env, row.repo_id) : null;
  if (!repo) throw new HttpError(404, "comment not found");
  const rc = await loadRepo(c, repo.owner, repo.name);
  if (rc.repo.archived) throw new HttpError(403, "This repository is archived (read-only)");
  return { id, rc };
}

api.patch("/comments/:id", async (c) => {
  const u = await requireUser(c, "write");
  const { id, rc } = await commentRepo(c);
  const b = await body<{ body: string }>(c, { body: "string" });
  await S.editComment(c.env, u, rc.repo.id, id, b.body ?? "", atLeast(rc.level, "admin"));
  return c.json({ ok: true });
});

api.delete("/comments/:id", async (c) => {
  const u = await requireUser(c, "write");
  const { id, rc } = await commentRepo(c);
  await S.deleteComment(c.env, u, rc.repo.id, id, atLeast(rc.level, "admin"));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ labels / milestones / roadmap
api.get("/repos/:o/:r/labels", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  return c.json(await S.listLabels(c.env, rc.repo.id));
});
api.post("/repos/:o/:r/labels", async (c) => {
  await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ name: string; color?: string; description?: string }>(c, { name: "string", color: "string", description: "string" });
  await S.upsertLabel(c.env, rc.repo.id, b);
  return c.json({ ok: true }, 201);
});

api.get("/repos/:o/:r/milestones", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  return c.json(await S.listMilestones(c.env, [rc.repo.id], queryOneOf(c, "state", ["open", "closed", "all"])));
});
api.post("/repos/:o/:r/milestones", async (c) => {
  await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ title: string; description?: string; start_date?: string; due_date?: string }>(c, { title: "string", description: "string", start_date: "string", due_date: "string" });
  const id = await S.upsertMilestone(c.env, rc.repo.id, { title: b.title, description: b.description, startDate: b.start_date, dueDate: b.due_date });
  return c.json(await S.getMilestone(c.env, rc.repo.id, id), 201);
});
api.patch("/repos/:o/:r/milestones/:id", async (c) => {
  await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const id = parseInt(c.req.param("id"), 10);
  const cur = await S.getMilestone(c.env, rc.repo.id, id);
  if (!cur) throw new HttpError(404, "milestone not found");
  const b = await body<{ title?: string; description?: string; start_date?: string | null; due_date?: string | null; state?: "open" | "closed" }>(c, { title: "string", description: "string", start_date: "string?", due_date: "string?", state: "string" });
  await S.upsertMilestone(c.env, rc.repo.id, {
    id,
    title: b.title ?? cur.title,
    description: b.description ?? cur.description,
    startDate: b.start_date !== undefined ? b.start_date : cur.start_date,
    dueDate: b.due_date !== undefined ? b.due_date : cur.due_date,
    state: b.state ?? cur.state,
  });
  return c.json(await S.getMilestone(c.env, rc.repo.id, id));
});

api.get("/repos/:o/:r/roadmap", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const d = await S.roadmapData(c.env, [rc.repo.id]);
  return c.json({ milestones: d.milestones, issues: d.issues.map(issueJson) });
});

api.get("/roadmap", async (c) => {
  const repos = await visibleRepos(c);
  const d = await S.roadmapData(c.env, repos.map((r) => r.id));
  return c.json({ milestones: d.milestones, issues: d.issues.map(issueJson) });
});

// ------------------------------------------------------------------ merge requests
api.get("/repos/:o/:r/merge_requests", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const r = await S.listMRs(c.env, rc.repo.id, queryOneOf(c, "state", ["open", "merged", "closed", "all"]) ?? "open", 100, 0, rc.hidden);
  return c.json({ counts: r.counts, merge_requests: r.mrs.map(mrJson) });
});

api.post("/repos/:o/:r/merge_requests", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ title: string; body?: string; source_branch: string; target_branch?: string; draft?: boolean }>(c, { title: "string", body: "string", source_branch: "string", target_branch: "string", draft: "boolean" });
  if (!b.source_branch) throw new HttpError(400, "source_branch is required");
  const mr = await S.createMR(c.env, rc.repo, u, { title: b.title, body: b.body, source: b.source_branch, target: b.target_branch, draft: b.draft }, rc.hidden, waitUntil(c));
  return c.json({ ...mrJson(mr), web_url: `${c.env.PUBLIC_URL}/${rc.repo.owner}/${rc.repo.name}/merge_requests/${mr.number}` }, 201);
});

api.get("/repos/:o/:r/merge_requests/:n", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const mr = await S.getMR(c.env, rc.repo.id, parseInt(c.req.param("n"), 10));
  if (!mr || S.mrHidden(mr, rc.hidden)) throw new HttpError(404, "merge request not found");
  const stub = repoStub(c.env, rc.repo);
  const src = await stub.rpcResolve("refs/heads/" + mr.source_branch, rc.hidden);
  const tgt = await stub.rpcResolve("refs/heads/" + mr.target_branch, rc.hidden);
  let compare = null;
  let mergeability = null;
  let diff = null;
  if (src && tgt) {
    compare = await stub.rpcCompare(tgt, src);
    if (mr.state === "open") mergeability = await stub.rpcMergeCheck(tgt, src);
    if (c.req.query("diff") !== "0") diff = await stub.rpcDiff(compare.mergeBase, src, { maxBytes: 800_000 });
  }
  const comments = await S.listComments(c.env, "mr", mr.id);
  const merged = await S.mergedChanges(c.env, rc.repo, mr, comments);
  if (merged) {
    compare = merged.cmp;
    if (c.req.query("diff") !== "0") diff = await stub.rpcDiff(compare.mergeBase, merged.head, { maxBytes: 800_000 });
  }
  return c.json({
    ...mrJson(mr),
    web_url: `${c.env.PUBLIC_URL}/${rc.repo.owner}/${rc.repo.name}/merge_requests/${mr.number}`,
    commits: compare?.commits.map((x) => ({ oid: x.oid, summary: x.summary, author: x.author.name })) ?? [],
    mergeability,
    diff,
    timeline: comments.map((x) => ({ id: x.id, kind: x.kind, author: x.author_name ?? null, body: x.body, path: x.path, line: x.line, event: x.data ? JSON.parse(x.data) : undefined, created_at: iso(x.created_at) })),
  });
});

api.patch("/repos/:o/:r/merge_requests/:n", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ title?: string; body?: string; state?: "open" | "closed"; draft?: boolean; target_branch?: string }>(c, { title: "string", body: "string", state: "string", draft: "boolean", target_branch: "string" });
  const mr = await S.updateMR(c.env, rc.repo, u, parseInt(c.req.param("n"), 10), { title: b.title, body: b.body, state: b.state, draft: b.draft, target: b.target_branch }, waitUntil(c));
  return c.json(mrJson(mr));
});

api.post("/repos/:o/:r/merge_requests/:n/comments", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "read");
  const mr = await S.getMR(c.env, rc.repo.id, parseInt(c.req.param("n"), 10));
  if (!mr || S.mrHidden(mr, rc.hidden)) throw new HttpError(404, "merge request not found");
  const b = await body<{ body: string; path?: string; line?: number; side?: "old" | "new" }>(c, { body: "string", path: "string", line: "number", side: "string" });
  const cm = await S.addComment(c.env, rc.repo, u, "mr", mr, b.body ?? "", waitUntil(c), b.path && b.line ? { path: b.path, line: b.line, side: b.side === "old" ? "old" : "new", commit: mr.head_oid ?? undefined } : undefined);
  return c.json({ id: cm.id, author: cm.author_name, body: cm.body, created_at: iso(cm.created_at) }, 201);
});

api.post("/repos/:o/:r/merge_requests/:n/merge", async (c) => {
  const u = await requireUser(c, "write");
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"), "write");
  const b = await body<{ method?: "merge" | "squash" | "ff"; message?: string; delete_branch?: boolean }>(c, { method: "string", message: "string", delete_branch: "boolean" });
  const mr = await S.getMR(c.env, rc.repo.id, parseInt(c.req.param("n"), 10));
  if (!mr || S.mrHidden(mr, rc.hidden)) throw new HttpError(404, "merge request not found");
  const rules = await import("../lib/db").then((m) => m.getBranchRules(c.env, rc.repo.id));
  void rules;
  const r = await S.mergeMR(c.env, rc.repo, u, mr.number, { method: b.method ?? "merge", message: b.message, deleteBranch: b.delete_branch }, waitUntil(c));
  return c.json({ merged: true, commit: r.oid });
});

// ------------------------------------------------------------------ activity
api.get("/repos/:o/:r/activity", async (c) => {
  const rc = await loadRepo(c, c.req.param("o"), c.req.param("r"));
  const r = await c.env.DB.prepare("SELECT a.*, u.username AS actor FROM activity a LEFT JOIN users u ON u.id = a.actor_id WHERE a.repo_id = ? ORDER BY a.id DESC LIMIT ?")
    .bind(rc.repo.id, rc.hidden.length ? 300 : 50)
    .all();
  let rows = r.results.map((x) => ({ ...x, kind: String(x.kind), data: JSON.parse(String(x.data)) as Record<string, unknown> }));
  if (rc.hidden.length) {
    // pushes to private branches and merge requests touching them are not for this caller
    const hiddenMrs = new Set(
      (await c.env.DB.prepare("SELECT number, source_branch, target_branch FROM merge_requests WHERE repo_id = ?").bind(rc.repo.id).all<{ number: number; source_branch: string; target_branch: string }>()).results
        .filter((m) => S.mrHidden(m, rc.hidden))
        .map((m) => m.number),
    );
    rows = rows.filter((x) => {
      const d = x.data;
      if (typeof d.branch === "string" && matchesAny("refs/heads/" + d.branch, rc.hidden)) return false;
      if (typeof d.ref === "string" && matchesAny(d.ref, rc.hidden)) return false;
      if (typeof d.tag === "string" && matchesAny("refs/tags/" + d.tag, rc.hidden)) return false;
      if (x.kind.startsWith("mr.") && hiddenMrs.has(Number(d.number))) return false;
      return true;
    });
  }
  return c.json(rows.slice(0, 50));
});

void logActivity;
