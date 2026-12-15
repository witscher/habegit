import type { Env } from "../env";
import { type User, type Repo, now, getCollaboratorRole, parseJsonArray } from "./db";
import { sha256Hex, uuid } from "./crypto";

export type Level = "none" | "public" | "read" | "write" | "admin";
const LEVELS: Level[] = ["none", "public", "read", "write", "admin"];
export const atLeast = (l: Level, min: Level) => LEVELS.indexOf(l) >= LEVELS.indexOf(min);

export interface Principal {
  user: User | null;
  via: "access" | "token" | "anon" | "dev";
  tokenScope?: "read" | "write" | "admin";
  tokenRepoIds?: string[] | null;
  tokenId?: string;
}

// ------------------------------------------------------------------ Access JWT
interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}
let certCache: { keys: Jwk[]; at: number } | null = null;

function b64urlDecode(s: string): Uint8Array {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

async function getCerts(env: Env, force = false): Promise<Jwk[]> {
  if (!force && certCache && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const r = await fetch(`${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error("failed to fetch Access certs");
  const j = (await r.json()) as { keys: Jwk[] };
  certCache = { keys: j.keys, at: Date.now() };
  return j.keys;
}

export interface AccessClaims {
  email?: string;
  common_name?: string;
  sub?: string;
  aud: string | string[];
  iss: string;
  exp: number;
  type?: string;
  identity_nonce?: string;
}

export async function verifyAccessJwt(env: Env, token: string): Promise<AccessClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]))) as AccessClaims;
    let keys = await getCerts(env);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) {
      keys = await getCerts(env, true);
      jwk = keys.find((k) => k.kid === header.kid);
    }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    if (!ok) return null;
    if (payload.exp < Date.now() / 1000) return null;
    if (payload.iss !== env.ACCESS_TEAM_DOMAIN) return null;
    const auds = env.ACCESS_AUD.split(",").map((s) => s.trim()).filter(Boolean);
    const tokenAuds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!tokenAuds.some((a) => auds.includes(a))) return null;
    return payload;
  } catch (e) {
    console.error("jwt verify failed", e);
    return null;
  }
}

function getCookie(req: Request, name: string): string | null {
  const c = req.headers.get("cookie");
  if (!c) return null;
  for (const part of c.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

// ------------------------------------------------------------------ users
function usernameFromEmail(email: string) {
  return (
    email
      .split("@")[0]
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "user"
  );
}

async function ensureUser(env: Env, email: string): Promise<User> {
  const existing = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<User>();
  if (existing) return existing;
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_service = 0").first<{ n: number }>();
  let base = usernameFromEmail(email);
  if (RESERVED.has(base)) base = base + "-user";
  let username = base;
  for (let i = 2; await env.DB.prepare("SELECT 1 FROM users WHERE username = ?").bind(username).first(); i++) username = `${base}${i}`;
  const user: User = { id: uuid(), username, email, display_name: null, is_admin: count && count.n > 0 ? 0 : 1, is_service: 0, created_at: now() };
  await env.DB.prepare("INSERT INTO users (id, username, email, display_name, is_admin, is_service, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(user.id, user.username, user.email, user.display_name, user.is_admin, 0, user.created_at)
    .run();
  return user;
}

/** Service tokens (Cloudflare Access service auth) act as the first site admin. */
async function serviceUser(env: Env): Promise<User | null> {
  return env.DB.prepare("SELECT * FROM users WHERE is_admin = 1 AND is_service = 0 ORDER BY created_at LIMIT 1").first<User>();
}

export const RESERVED = new Set([
  "api", "git", "mcp", "agents.md", "llms.txt", "device", "register", "token", "authorize", "healthz", "p", "static", "new", "import", "settings", "admin", "explore", "roadmap", "login", "logout", "issues", "merge_requests", "search", "help", "favicon.ico", "robots.txt", "cdn-cgi", "assets", "user", "users", "dashboard",
]);

// ------------------------------------------------------------------ tokens
export const TOKEN_PREFIX = "hbg_";

export function extractTokens(req: Request): string[] {
  const out: string[] = [];
  const h = req.headers.get("authorization");
  if (h) {
    // Lenient parsing: proxies may merge or prepend Authorization values.
    for (const m of h.matchAll(/Basic\s+([A-Za-z0-9+/=]+)/gi)) {
      try {
        const dec = atob(m[1]);
        const idx = dec.indexOf(":");
        const pass = idx >= 0 ? dec.slice(idx + 1) : dec;
        const user = idx >= 0 ? dec.slice(0, idx) : "";
        if (pass.startsWith(TOKEN_PREFIX)) out.push(pass);
        else if (user.startsWith(TOKEN_PREFIX)) out.push(user);
      } catch {}
    }
    for (const m of h.matchAll(/hbg_[A-Za-z0-9]{20,}/g)) out.push(m[0]);
  }
  const x = req.headers.get("x-habegit-token");
  if (x && x.startsWith(TOKEN_PREFIX)) out.push(x.trim());
  return [...new Set(out)];
}

async function principalFromToken(env: Env, token: string): Promise<Principal | null> {
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare("SELECT t.id AS token_id, t.scope, t.repo_ids, t.expires_at, t.last_used_at, u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?")
    .bind(hash)
    .first<User & { token_id: string; scope: "read" | "write" | "admin"; repo_ids: string | null; expires_at: number | null; last_used_at: number | null }>();
  if (!row) return null;
  if (row.expires_at && row.expires_at < now()) return null;
  if (!row.last_used_at || now() - row.last_used_at > 300) {
    await env.DB.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(now(), row.token_id).run();
  }
  const { token_id, scope, repo_ids, expires_at, last_used_at, ...user } = row;
  void expires_at;
  void last_used_at;
  return { user: user as User, via: "token", tokenScope: scope, tokenRepoIds: repo_ids ? parseJsonArray(repo_ids) : null, tokenId: token_id };
}

export class AuthError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Resolve the caller. Tokens win over Access identities. Invalid tokens raise 401.
 */
export async function resolvePrincipal(env: Env, req: Request, opts: { cookie?: boolean } = {}): Promise<Principal> {
  const tokens = extractTokens(req);
  if (tokens.length) {
    for (const t of tokens) {
      const p = await principalFromToken(env, t);
      if (p) return p;
    }
    throw new AuthError(401, "invalid or expired token");
  }
  // git and MCP clients never use the browser's Access cookie; ignoring it there means a cross-site
  // request from another page cannot act with the visitor's session (CSRF).
  const jwt = req.headers.get("cf-access-jwt-assertion") ?? (opts.cookie === false ? null : getCookie(req, "CF_Authorization"));
  if (jwt) {
    const claims = await verifyAccessJwt(env, jwt);
    if (claims) {
      if (claims.email) return { user: await ensureUser(env, claims.email.toLowerCase()), via: "access" };
      if (claims.common_name) {
        const u = await serviceUser(env);
        if (u) return { user: u, via: "access" };
      }
    }
  }
  // local dev: everyone is DEV_USER_EMAIL, unless the request asks to be anonymous (header or cookie)
  if (env.DEV_USER_EMAIL && !req.headers.get("x-habegit-dev-anon") && getCookie(req, "habegit_dev_anon") !== "1") {
    return { user: await ensureUser(env, env.DEV_USER_EMAIL), via: "dev" };
  }
  return { user: null, via: "anon" };
}

// ------------------------------------------------------------------ permissions
export async function repoLevel(env: Env, p: Principal, repo: Repo): Promise<Level> {
  let level: Level = "none";
  const u = p.user;
  if (u) {
    if (u.is_admin || repo.owner_id === u.id) level = "admin";
    else {
      const role = await getCollaboratorRole(env, repo.id, u.id);
      if (role) level = role as Level;
    }
    if (p.via === "token") {
      if (p.tokenRepoIds && !p.tokenRepoIds.includes(repo.id)) level = "none";
      const cap: Level = p.tokenScope === "read" ? "read" : p.tokenScope === "write" ? "write" : "admin";
      if (!atLeast(cap, level)) level = cap;
    }
  }
  if (level === "none" && repo.visibility === "public") level = "public";
  return level;
}

export function hiddenPatterns(repo: Repo, level: Level): string[] {
  if (atLeast(level, "read")) return [];
  return parseJsonArray(repo.private_branches);
}

/**
 * For lists across repositories: the ids of those the caller can read (owner, collaborator, site admin),
 * honouring a token's repository limit. Everything else is at most public-level, so private branches stay hidden.
 */
export async function readableRepoIds(env: Env, p: Principal, repos: { id: string; owner_id: string; visibility: string }[]): Promise<Set<string>> {
  const out = new Set<string>();
  const u = p.user;
  if (!u) return out;
  const collab = new Set(
    (await env.DB.prepare("SELECT repo_id FROM collaborators WHERE user_id = ?").bind(u.id).all<{ repo_id: string }>()).results.map((r) => r.repo_id),
  );
  for (const r of repos) {
    if (p.via === "token" && p.tokenRepoIds && !p.tokenRepoIds.includes(r.id)) continue;
    if (u.is_admin || r.owner_id === u.id || collab.has(r.id)) out.add(r.id);
  }
  return out;
}

/** A token restricted to some repositories must not see or manage anything outside them. */
export function tokenAllowsRepo(p: Principal, repo: { id: string; visibility: string }): boolean {
  return !(p.via === "token" && p.tokenRepoIds) || p.tokenRepoIds.includes(repo.id) || repo.visibility === "public";
}

export function canUseToken(p: Principal, needed: "read" | "write" | "admin"): boolean {
  if (p.via !== "token") return true;
  const order = ["read", "write", "admin"];
  return order.indexOf(p.tokenScope ?? "read") >= order.indexOf(needed);
}
