import { Hono } from "hono";
import type { Env } from "../env";
import { getRepo } from "../lib/db";
import { resolvePrincipal, repoLevel, atLeast, AuthError, type Principal } from "../lib/auth";
import { handleLfs } from "./lfs";
import { buildGitCtx, repoStub, createRepo, validRepoName } from "../lib/services";

export const git = new Hono<{ Bindings: Env }>();

function unauthorized(msg = "Authentication required") {
  return new Response(msg + "\n", { status: 401, headers: { "www-authenticate": 'Basic realm="habegit"', "content-type": "text/plain" } });
}

git.all("/:owner/:repo/*", async (c) => {
  const owner = c.req.param("owner");
  const name = c.req.param("repo").replace(/\.git$/, "");
  const url = new URL(c.req.url);
  const rest = "/" + url.pathname.split("/").slice(4).join("/");
  if (rest.startsWith("/info/lfs/")) return handleLfs(c.env, c.req.raw, owner, name, rest.slice("/info/lfs/".length));
  const isReceive = url.searchParams.get("service") === "git-receive-pack" || rest.endsWith("/git-receive-pack");
  const isUpload = url.searchParams.get("service") === "git-upload-pack" || rest.endsWith("/git-upload-pack");
  if (!isReceive && !isUpload) return new Response("Only the smart HTTP protocol is supported\n", { status: 404 });

  let p: Principal;
  try {
    p = await resolvePrincipal(c.env, c.req.raw, { cookie: false });
  } catch (e) {
    if (e instanceof AuthError) return unauthorized(e.message);
    throw e;
  }
  let repo = await getRepo(c.env, owner, name);
  if (!repo) {
    // push-to-create in your own namespace
    if (isReceive && p.user && p.user.username.toLowerCase() === owner.toLowerCase() && (p.via !== "token" || p.tokenScope !== "read") && validRepoName(name)) {
      repo = await createRepo(c.env, p.user, { name, visibility: "private" });
    } else if (!p.user) return unauthorized();
    else return new Response("Repository not found\n", { status: 404 });
  }
  const level = await repoLevel(c.env, p, repo);
  if (level === "none") return p.user ? new Response("Repository not found\n", { status: 404 }) : unauthorized();
  if (isReceive && !atLeast(level, "write")) return p.user ? new Response("You do not have write access to this repository\n", { status: 403 }) : unauthorized();
  if (isReceive && repo.archived) return new Response("This repository is archived (read-only)\n", { status: 403 });
  const ctx = await buildGitCtx(c.env, p, repo, level);
  const headers = new Headers(c.req.raw.headers);
  headers.delete("authorization");
  headers.delete("cookie");
  headers.set("x-habegit-ctx", JSON.stringify(ctx));
  const fwd = new Request(`https://repo.internal${rest}${url.search}`, { method: c.req.method, headers, body: c.req.raw.body });
  return repoStub(c.env, repo).fetch(fwd);
});
