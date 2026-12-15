/** @jsxImportSource hono/jsx */
import { Hono } from "hono";
import type { AppEnv } from "../lib/ctx";
import { principal, checkCsrf } from "../lib/ctx";
import { HttpError } from "../lib/services";
import { AuthError } from "../lib/auth";
import { Layout } from "./components";
import { registerCodeRoutes } from "./code";
import { registerIssueRoutes } from "./issues";
import { registerMrRoutes } from "./mrs";
import { registerSettingsRoutes } from "./settings";
import { registerHomeRoutes } from "./home";
import { registerDeviceRoutes } from "./device";

export const ui = new Hono<AppEnv>();

/** Only same-site paths are allowed as a post-login target. */
export function safeNext(v: string | undefined | null): string {
  if (!v || !v.startsWith("/") || /[\x00-\x20\x7f\\]/.test(v)) return "/";
  try {
    const u = new URL(v, "https://same.invalid");
    if (u.origin !== "https://same.invalid") return "/";
    return u.pathname + u.search + u.hash;
  } catch {
    return "/";
  }
}

const isLoginPath = (path: string) => path === "/login" || path.startsWith("/login/");

ui.onError(async (err, c) => {
  const status = err instanceof HttpError || err instanceof AuthError ? err.status : 500;
  if (status === 500) console.error("ui error", err);
  let user = null;
  try {
    user = (await principal(c)).user;
  } catch {}
  const here = c.req.path + (new URL(c.req.url).search || "");
  // signed-out visitor opening a page that needs an account → sign in, then come back
  if (status === 401 && !user && c.req.method === "GET" && !isLoginPath(c.req.path)) {
    return c.redirect(`/login?next=${encodeURIComponent(here)}`);
  }
  const title = status === 404 ? "404 — not found" : status === 401 ? "Sign in required" : status === 403 ? "Access denied" : "Something went wrong";
  return c.html(
    <Layout title={status === 404 ? "Not found" : "Error"} user={user}>
      <main class="wrap-narrow">
        <div class="hero">
          <h1>{title}</h1>
          <p class="muted">{status === 500 ? "An unexpected error occurred." : err.message}</p>
          {!user && (status === 404 || status === 401) && !isLoginPath(c.req.path) ? (
            <p class="muted small">Private repositories are only visible after signing in.</p>
          ) : null}
          <div class="row" style="justify-content:center">
            {!user && !isLoginPath(c.req.path) ? (
              <a class="btn primary" href={`/login?next=${encodeURIComponent(c.req.method === "GET" ? here : "/")}`}>
                Sign in
              </a>
            ) : null}
            <a class="btn" href="/">
              Go home
            </a>
          </div>
        </div>
      </main>
    </Layout>,
    status as 404,
  );
});

// Old read-only URLs (/p/...) now live at the normal paths, which work for everyone.
ui.get("/p", (c) => c.redirect("/explore", 301));
ui.get("/p/*", (c) => c.redirect(safeNext((c.req.path.slice(2) || "/") + (new URL(c.req.url).search || "")), 301));

// Everyone can read: anonymous visitors see public repositories, and every page or action that needs an
// account answers 401 (GET → redirect to /login). Signed-in browsers carry the Cloudflare Access cookie,
// which is verified on every path; only /login itself is protected by Access.
ui.use("*", async (c, next) => {
  const p = await principal(c);
  // tokens are for git, the REST API and MCP; their scope and repo limits are not modelled in the web UI
  if (p.via === "token") throw new HttpError(403, "Access tokens work with git, the REST API (/api/v1) and MCP (/mcp), not with the web UI.");
  if (p.user) checkCsrf(c, p);
  await next();
});

// Cloudflare Access protects /login and /login/*: reaching this handler means the browser just signed in.
ui.get("/login", async (c) => {
  const p = await principal(c);
  const next = safeNext(c.req.query("next"));
  if (p.user && (p.via === "access" || p.via === "dev")) return c.redirect(next);
  throw new HttpError(401, "Signing in goes through Cloudflare Access, which is not configured for /login on this host.");
});

registerDeviceRoutes(ui);
registerSettingsRoutes(ui);
registerHomeRoutes(ui);
registerCodeRoutes(ui, "", false);
registerIssueRoutes(ui, "", false);
registerMrRoutes(ui, "", false);
