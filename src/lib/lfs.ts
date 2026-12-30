import type { Env } from "../env";
import { now, type Repo } from "./db";
import { hmacHex, timingSafeEqual } from "./crypto";

/** Largest single LFS file: uploads pass through the Worker, so the zone's request body limit applies. */
export const LFS_MAX_FILE = 500_000_000;
const URL_TTL = 3600;

export interface LfsPointer {
  oid: string; // sha256 of the content
  size: number;
}

/** Parse a Git LFS pointer file (the small text file git stores instead of the content). */
export function parseLfsPointer(text: string | null | undefined): LfsPointer | null {
  if (!text || text.length > 1024 || !text.startsWith("version https://git-lfs.github.com/spec/v1\n")) return null;
  const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(text)?.[1];
  const size = /^size (\d{1,15})$/m.exec(text)?.[1];
  return oid && size !== undefined ? { oid, size: Number(size) } : null;
}

const r2Prefix = (repoId: string) => `lfs/${repoId}/`;
const r2Key = (repoId: string, oid: string) => r2Prefix(repoId) + oid;

/** Which of these files does the repository have? oid → size */
export async function lfsStored(env: Env, repoId: string, oids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < oids.length; i += 90) {
    const part = oids.slice(i, i + 90);
    const r = await env.DB.prepare(`SELECT oid, size FROM lfs_objects WHERE repo_id = ? AND oid IN (${part.map(() => "?").join(",")})`)
      .bind(repoId, ...part)
      .all<{ oid: string; size: number }>();
    for (const x of r.results) out.set(x.oid, x.size);
  }
  return out;
}

export async function lfsUsage(env: Env, repoId: string): Promise<{ files: number; bytes: number }> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM lfs_objects WHERE repo_id = ?").bind(repoId).first<{ files: number; bytes: number }>();
  return r ?? { files: 0, bytes: 0 };
}

export async function deleteLfs(env: Env, repoId: string) {
  for (;;) {
    const list = await env.BLOBS.list({ prefix: r2Prefix(repoId) });
    if (!list.objects.length) break;
    await env.BLOBS.delete(list.objects.map((o) => o.key));
  }
  await env.DB.prepare("DELETE FROM lfs_objects WHERE repo_id = ?").bind(repoId).run();
}

// ------------------------------------------------------------------ signed transfer URLs
type Op = "upload" | "download";

function signature(env: Env, op: Op, repoId: string, oid: string, size: number, exp: number) {
  if (!env.ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY is not configured");
  return hmacHex(env.ENCRYPTION_KEY, ["lfs-transfer", op, repoId, oid, size, exp].join("|"));
}

/** Short-lived URL for exactly one file and one direction, so transfers need no further sign-in. */
export async function signedTransfer(env: Env, base: string, op: Op, repoId: string, oid: string, size: number) {
  const exp = now() + URL_TTL;
  const sig = await signature(env, op, repoId, oid, size, exp);
  return { href: `${base}/${oid}?op=${op}&size=${size}&exp=${exp}&sig=${sig}`, expires_in: URL_TTL };
}

export async function checkTransfer(env: Env, url: URL, op: Op, repoId: string, oid: string): Promise<number | null> {
  const size = Number(url.searchParams.get("size"));
  const exp = Number(url.searchParams.get("exp"));
  if (url.searchParams.get("op") !== op || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(exp) || exp < now()) return null;
  return timingSafeEqual(url.searchParams.get("sig") ?? "", await signature(env, op, repoId, oid, size, exp)) ? size : null;
}

// ------------------------------------------------------------------ content
/** Store an uploaded file. R2 rejects it unless its SHA-256 is the oid; returns an error message or null. */
export async function putLfs(env: Env, repo: Repo, oid: string, size: number, req: Request): Promise<string | null> {
  const len = req.headers.get("content-length");
  if (len !== null && Number(len) !== size) return `expected ${size} bytes, got ${len}`;
  try {
    let body: ReadableStream | Uint8Array = new Uint8Array(0);
    if (req.body && size > 0) {
      const fixed = new FixedLengthStream(size);
      // a short or long body errors the stream, which also fails the put below
      req.body.pipeTo(fixed.writable).catch(() => {});
      body = fixed.readable;
    }
    await env.BLOBS.put(r2Key(repo.id, oid), body, { sha256: oid });
  } catch (e) {
    console.error("lfs upload failed", repo.id, oid, e);
    return "upload rejected: size or SHA-256 does not match";
  }
  await env.DB.prepare("INSERT INTO lfs_objects (repo_id, oid, size, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(repo.id, oid, size, now()).run();
  return null;
}

/** Stream a stored file, honouring a single byte range (resumed downloads, video seeking). Null if it is not there. */
export async function serveLfs(env: Env, repoId: string, oid: string, req: Request, headers: Record<string, string> = {}): Promise<Response | null> {
  const size = (await lfsStored(env, repoId, [oid])).get(oid);
  if (size === undefined) return null;
  const h: Record<string, string> = { "content-type": "application/octet-stream", "accept-ranges": "bytes", ...headers };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  let offset = 0;
  let end = size - 1;
  let partial = false;
  if (m && (m[1] || m[2])) {
    partial = true;
    if (m[1]) {
      offset = Number(m[1]);
      if (m[2]) end = Math.min(end, Number(m[2]));
    } else offset = Math.max(0, size - Number(m[2]));
    if (offset > end) return new Response("range not satisfiable\n", { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  const length = end - offset + 1;
  const obj = await env.BLOBS.get(r2Key(repoId, oid), partial ? { range: { offset, length } } : undefined);
  if (!obj) return null;
  h["content-length"] = String(length);
  if (partial) h["content-range"] = `bytes ${offset}-${end}/${size}`;
  return new Response(obj.body, { status: partial ? 206 : 200, headers: h });
}
