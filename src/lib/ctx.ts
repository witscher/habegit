import type { Context } from "hono";
import type { Env } from "../env";
import { getRepo, type Repo } from "./db";
import { resolvePrincipal, repoLevel, atLeast, hiddenPatterns, type Principal, type Level } from "./auth";
import { HttpError } from "./services";

export type AppEnv = { Bindings: Env; Variables: { p: Principal } };
export type C = Context<AppEnv>;

export async function principal(c: C): Promise<Principal> {
  let p = c.get("p");
  if (!p) {
    p = await resolvePrincipal(c.env, c.req.raw);
    c.set("p", p);
  }
  return p;
}

export interface RepoCtx {
  repo: Repo;
  level: Level;
  hidden: string[];
  p: Principal;
}

export async function loadRepo(c: C, owner: string, name: string, min: Level = "public"): Promise<RepoCtx> {
  const p = await principal(c);
  const repo = await getRepo(c.env, owner, name.replace(/\.git$/, ""));
  if (!repo) throw new HttpError(404, "Repository not found");
  const level = await repoLevel(c.env, p, repo);
  if (level === "none") throw new HttpError(404, "Repository not found");
  if (!atLeast(level, min)) throw new HttpError(p.user ? 403 : 401, min === "write" ? "Write access required" : min === "admin" ? "Admin access required" : "Access denied");
  // archived repositories are read-only; admin actions (settings) stay possible so they can be un-archived
  if (repo.archived && min !== "admin" && !["GET", "HEAD", "OPTIONS"].includes(c.req.method)) throw new HttpError(403, "This repository is archived (read-only)");
  return { repo, level, hidden: hiddenPatterns(repo, level), p };
}

export function waitUntil(c: C) {
  return (p: Promise<unknown>) => c.executionCtx.waitUntil(p);
}

/** Basic CSRF protection for cookie-authenticated, state-changing requests. */
export function checkCsrf(c: C, p: Principal) {
  if (p.via === "token" || p.via === "anon") return;
  const m = c.req.method;
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return;
  if (c.req.header("x-habegit-csrf")) return;
  const origin = c.req.header("origin");
  const host = new URL(c.req.url).host;
  if (origin) {
    try {
      if (new URL(origin).host === host) return;
    } catch {}
    throw new HttpError(403, "cross-site request blocked");
  }
  const ref = c.req.header("referer");
  if (ref) {
    try {
      if (new URL(ref).host === host) return;
    } catch {}
  }
  throw new HttpError(403, "cross-site request blocked (missing Origin)");
}
