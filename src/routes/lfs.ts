import type { Env } from "../env";
import type { Repo } from "../lib/db";
import { getRepo } from "../lib/db";
import { resolvePrincipal, repoLevel, atLeast, hiddenPatterns, AuthError, type Principal } from "../lib/auth";
import { repoStub } from "../lib/services";
import { LFS_MAX_FILE, checkTransfer, lfsStored, putLfs, serveLfs, signedTransfer } from "../lib/lfs";

// Git LFS server: batch API with the "basic" transfer.
// https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md

const OID = /^[0-9a-f]{64}$/;
const MAX_BATCH = 1000;

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/vnd.git-lfs+json", "cache-control": "no-store", ...headers } });
}
const fail = (status: number, message: string) => reply(status, { message });
const unauthorized = (message = "Authentication required") => reply(401, { message }, { "www-authenticate": 'Basic realm="habegit"', "lfs-authenticate": 'Basic realm="habegit"' });

/** Handles /git/<owner>/<repo>.git/info/lfs/<rest> */
export async function handleLfs(env: Env, req: Request, owner: string, name: string, rest: string): Promise<Response> {
  const url = new URL(req.url);

  // file transfer: the signed URL from the batch reply is the authorization
  const file = /^objects\/([0-9a-f]{64})$/.exec(rest);
  if (file) {
    const oid = file[1];
    const repo = await getRepo(env, owner, name);
    if (!repo) return fail(404, "Repository not found");
    if (req.method === "PUT") {
      const size = await checkTransfer(env, url, "upload", repo.id, oid);
      if (size === null) return fail(403, "upload link is invalid or has expired");
      const blocked = uploadBlocked(env, repo);
      if (blocked) return fail(403, blocked);
      const err = await putLfs(env, repo, oid, size, req);
      return err ? fail(422, err) : reply(200, {});
    }
    if (req.method === "GET") {
      if ((await checkTransfer(env, url, "download", repo.id, oid)) === null) return fail(403, "download link is invalid or has expired");
      return (await serveLfs(env, repo.id, oid, req, { "x-content-type-options": "nosniff", "content-disposition": "attachment" })) ?? fail(404, "file not found");
    }
    return fail(405, "method not allowed");
  }
  // 404 is how a server says it has no locking; clients then carry on without it
  if (rest !== "objects/batch") return fail(404, rest.startsWith("locks") ? "File locking is not supported" : "Not found");
  if (req.method !== "POST") return fail(405, "method not allowed");

  let p: Principal;
  try {
    p = await resolvePrincipal(env, req, { cookie: false });
  } catch (e) {
    if (e instanceof AuthError) return unauthorized(e.message);
    throw e;
  }
  const repo = await getRepo(env, owner, name);
  const level = repo ? await repoLevel(env, p, repo) : "none";
  if (!repo || level === "none") return p.user ? fail(404, "Repository not found") : unauthorized();

  let b: { operation?: string; transfers?: string[]; hash_algo?: string; objects?: { oid?: unknown; size?: unknown }[] };
  try {
    b = await req.json();
  } catch {
    return fail(400, "invalid JSON body");
  }
  if (!b || (b.operation !== "upload" && b.operation !== "download") || !Array.isArray(b.objects)) return fail(422, "operation must be 'upload' or 'download', with a list of objects");
  if (b.hash_algo && b.hash_algo !== "sha256") return fail(409, "only sha256 is supported");
  if (Array.isArray(b.transfers) && b.transfers.length && !b.transfers.includes("basic")) return fail(422, "only the 'basic' transfer is supported");
  if (b.objects.length > MAX_BATCH) return fail(413, `at most ${MAX_BATCH} objects per request`);

  const upload = b.operation === "upload";
  if (upload) {
    if (!atLeast(level, "write")) return p.user ? fail(403, "You do not have write access to this repository") : unauthorized();
    const blocked = uploadBlocked(env, repo);
    if (blocked) return fail(403, blocked);
  }

  const objects = b.objects.map((o) => ({ oid: String(o?.oid ?? ""), size: Number(o?.size) }));
  const oids = [...new Set(objects.map((o) => o.oid).filter((o) => OID.test(o)))];
  const stored = await lfsStored(env, repo.id, oids);
  if (!upload) {
    // callers who cannot see private branches only get files that a visible branch or tag refers to
    const hidden = hiddenPatterns(repo, level);
    if (hidden.length) {
      const visible = new Set(stored.size ? await repoStub(env, repo).rpcLfsVisible(hidden, [...stored.keys()]) : []);
      for (const oid of [...stored.keys()]) if (!visible.has(oid)) stored.delete(oid);
      // git-lfs only sends credentials when asked; whoever has some may see more
      if (!p.user && oids.some((o) => !stored.has(o))) return unauthorized();
    }
  }

  const base = `${env.PUBLIC_URL}/git/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}.git/info/lfs/objects`;
  const out = [];
  for (const { oid, size } of objects) {
    const err = (code: number, message: string) => out.push({ oid, size: Number.isFinite(size) ? size : 0, error: { code, message } });
    if (!OID.test(oid) || !Number.isSafeInteger(size) || size < 0) {
      err(422, "invalid oid or size");
      continue;
    }
    const have = stored.get(oid);
    if (upload) {
      if (have !== undefined) out.push({ oid, size }); // already there: nothing to transfer
      else if (size > LFS_MAX_FILE) err(422, `file is too large (${Math.ceil(size / 1e6)} MB, the limit is ${LFS_MAX_FILE / 1e6} MB)`);
      else out.push({ oid, size, authenticated: true, actions: { upload: await signedTransfer(env, base, "upload", repo.id, oid, size) } });
    } else if (have === undefined) err(404, "file was never uploaded to habeGit");
    else out.push({ oid, size: have, authenticated: true, actions: { download: await signedTransfer(env, base, "download", repo.id, oid, have) } });
  }
  return reply(200, { transfer: "basic", hash_algo: "sha256", objects: out });
}

function uploadBlocked(env: Env, repo: Repo): string | null {
  if (repo.archived) return "This repository is archived (read-only)";
  if (!repo.lfs_enabled) return `Git LFS is turned off for this repository. A repository admin can turn it on at ${env.PUBLIC_URL}/${repo.owner}/${repo.name}/settings/general`;
  return null;
}
