/** @jsxImportSource hono/jsx */
import { Hono } from "hono";
import type { AppEnv } from "../lib/ctx";
import { principal, checkCsrf } from "../lib/ctx";
import { HttpError } from "../lib/services";
import { AuthError } from "../lib/auth";
import { getRepo } from "../lib/db";
import { Layout } from "./components";
import { registerCodeRoutes } from "./code";
import { registerIssueRoutes } from "./issues";
import { registerMrRoutes } from "./mrs";
import { registerSettingsRoutes } from "./settings";
import { registerHomeRoutes } from "./home";
import { registerDeviceRoutes } from "./device";

export const ui = new Hono<AppEnv>();

ui.onError(async (err, c) => {
  const status = err instanceof HttpError || err instanceof AuthError ? err.status : 500;
  if (status === 500) console.error("ui error", err);
  let user = null;
  try {
    user = (await principal(c)).user;
  } catch {}
  const publicMode = c.req.path.startsWith("/p/") || c.req.path === "/p";
  return c.html(
    <Layout title={status === 404 ? "Not found" : "Error"} user={publicMode ? null : user} publicMode={publicMode}>
      <main class="wrap-narrow">
        <div class="hero">
          <h1>{status === 404 ? "404 — not found" : status === 401 ? "Sign in required" : status === 403 ? "Access denied" : "Something went wrong"}</h1>
          <p class="muted">{status === 500 ? "An unexpected error occurred." : err.message}</p>
          <p>
            <a class="btn" href={publicMode ? "/p" : "/"}>
              Go home
            </a>
          </p>
        </div>
      </main>
    </Layout>,
    status as 404,
  );
});

// public read-only area: redirect signed-in users to the full UI
ui.use("/p/*", async (c, next) => {
  const p = await principal(c);
  if (p.user && (p.via === "access" || p.via === "dev") && !c.req.query("public")) {
    const target = c.req.path.replace(/^\/p/, "") || "/";
    return c.redirect(target + (new URL(c.req.url).search || ""));
  }
  if (c.req.method !== "GET" && c.req.method !== "HEAD") throw new HttpError(405, "read-only");
  await next();
});

// everything else requires a signed-in user (normally enforced by Cloudflare Access)
ui.use("*", async (c, next) => {
  if (c.req.path === "/p" || c.req.path.startsWith("/p/")) return next();
  const p = await principal(c);
  if (!p.user) {
    // anonymous visitor on a public repository URL → public view
    const m = /^\/([^/]+)\/([^/]+)(\/.*)?$/.exec(c.req.path);
    if (m && c.req.method === "GET") {
      const repo = await getRepo(c.env, m[1], m[2]);
      if (repo?.visibility === "public") return c.redirect(`/p${c.req.path}`);
    }
    throw new HttpError(401, "Please sign in through Cloudflare Access. Public repositories are available at /p.");
  }
  checkCsrf(c, p);
  await next();
});

registerDeviceRoutes(ui);
registerSettingsRoutes(ui);
registerHomeRoutes(ui);
registerCodeRoutes(ui, "/p", true);
registerIssueRoutes(ui, "/p", true);
registerMrRoutes(ui, "/p", true);
registerCodeRoutes(ui, "", false);
registerIssueRoutes(ui, "", false);
registerMrRoutes(ui, "", false);
