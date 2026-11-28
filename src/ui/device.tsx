/** @jsxImportSource hono/jsx */
import type { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import { principal } from "../lib/ctx";
import { HttpError } from "../lib/services";
import { now } from "../lib/db";
import { findPendingByUserCode, normalizeUserCode } from "../api/device";
import { Icon, Layout, Flash, timeAgo } from "./components";
import { redirect, flashFrom } from "./common";

const SCOPES: [string, string][] = [
  ["read", "read — clone, fetch and read issues and merge requests"],
  ["write", "write — also push, create repositories, issues and merge requests"],
  ["admin", "admin — also repository settings, collaborators and tokens"],
];

async function browserUser(c: C) {
  const p = await principal(c);
  // approving must happen in a real browser session (Cloudflare Access), never with a token
  if (!p.user || (p.via !== "access" && p.via !== "dev")) throw new HttpError(401, "Open this page in your browser and sign in through Cloudflare Access.");
  return p.user;
}

function Shell({ c, user, title, children }: { c: C; user: Awaited<ReturnType<typeof browserUser>>; title: string; children: unknown }) {
  return (
    <Layout title={title} user={user}>
      <main class="wrap-narrow device">
        <Flash msg={flashFrom(c)} />
        {children as never}
      </main>
    </Layout>
  );
}

async function devicePage(c: C) {
  const user = await browserUser(c);
  const raw = c.req.query("code") ?? "";
  const code = raw ? normalizeUserCode(raw) : null;
  const row = code ? await findPendingByUserCode(c.env, code) : null;

  if (!row || row.status !== "pending") {
    return c.html(
      <Shell c={c} user={user} title="Connect a device">
        <div class="box device-card">
          <div class="box-head">
            <Icon name="terminal" /> <strong>Connect a coding agent</strong>
          </div>
          <div class="box-body">
            {raw ? (
              <div class="flash err">
                {row && row.status !== "pending" ? "This code was already used." : "That code is unknown or expired. Codes are valid for 10 minutes — ask your agent to start the sign-in again."}
              </div>
            ) : null}
            <p class="muted">Enter the code your agent or terminal shows.</p>
            <form method="get" action="/login/device" class="row">
              <input type="text" name="code" placeholder="XXXX-XXXX" autocomplete="off" autocapitalize="characters" spellcheck={false} class="mono code-input" value={raw} required />
              <button class="btn primary" type="submit">
                Continue
              </button>
            </form>
          </div>
        </div>
      </Shell>,
    );
  }

  const age = timeAgo(row.created_at);
  const left = Math.max(0, Math.round((row.expires_at - now()) / 60));
  return c.html(
    <Shell c={c} user={user} title="Authorize device">
      <div class="box device-card">
        <div class="box-head">
          <Icon name="shield" /> <strong>Authorize access to your habeGit account</strong>
        </div>
        <div class="box-body">
          <p class="device-who">
            <strong>{row.client_name}</strong>
            {row.hostname ? (
              <>
                {" "}
                on <strong class="mono">{row.hostname}</strong>
              </>
            ) : null}{" "}
            wants a personal access token for <strong>{user.username}</strong>.
          </p>
          <div class="device-code mono" aria-label="confirmation code">
            {row.user_code}
          </div>
          <p class="small muted center">Only continue if this code matches the one shown by your agent.</p>
          <table class="simple small mt16">
            <tr>
              <td>Requested</td>
              <td>
                {age}
                {row.requester_location ? ` from ${row.requester_location}` : ""}
                {row.requester_ip ? <span class="muted mono"> ({row.requester_ip})</span> : null}
              </td>
            </tr>
            {row.user_agent ? (
              <tr>
                <td>Client</td>
                <td class="mono muted">{row.user_agent}</td>
              </tr>
            ) : null}
            <tr>
              <td>Code expires</td>
              <td>in {left} min</td>
            </tr>
          </table>
          <form method="post" action="/login/device" class="mt16">
            <input type="hidden" name="code" value={row.user_code} />
            <div class="field">
              <label>Permission</label>
              <select name="scope">
                {SCOPES.map(([v, l]) => (
                  <option value={v} selected={v === row.scope}>
                    {l}
                  </option>
                ))}
              </select>
              <div class="hint">The token never expires. You can revoke it any time under Settings → Access tokens.</div>
            </div>
            <div class="row">
              <button class="btn primary" type="submit" name="decision" value="approve">
                <Icon name="check" /> Authorize
              </button>
              <button class="btn" type="submit" name="decision" value="deny">
                <Icon name="x" /> Deny
              </button>
            </div>
          </form>
        </div>
      </div>
    </Shell>,
  );
}

export function registerDeviceRoutes(app: Hono<AppEnv>) {
  app.get("/login/device", (c) => devicePage(c));
  app.post("/login/device", async (c) => {
    const user = await browserUser(c);
    const f = await c.req.formData();
    const code = normalizeUserCode(String(f.get("code") ?? ""));
    const row = code ? await findPendingByUserCode(c.env, code) : null;
    if (!row || row.status !== "pending") return redirect(c, "/login/device", { err: "That code is unknown, expired or already used." });
    const decision = String(f.get("decision") ?? "");
    if (decision === "deny") {
      await c.env.DB.prepare("UPDATE device_auth SET status = 'denied', user_id = ? WHERE id = ? AND status = 'pending'").bind(user.id, row.id).run();
      return c.html(
        <Shell c={c} user={user} title="Request denied">
          <div class="hero">
            <h1>Request denied</h1>
            <p class="muted">No token was created. You can close this tab.</p>
          </div>
        </Shell>,
      );
    }
    if (decision !== "approve") throw new HttpError(400, "invalid decision");
    const s = String(f.get("scope") ?? row.scope);
    const scope = s === "read" || s === "admin" ? s : "write";
    await c.env.DB.prepare("UPDATE device_auth SET status = 'approved', user_id = ?, approved_scope = ? WHERE id = ? AND status = 'pending'").bind(user.id, scope, row.id).run();
    return c.html(
      <Shell c={c} user={user} title="Device connected">
        <div class="hero">
          <h1>
            <Icon name="check" /> Connected
          </h1>
          <p>
            <strong>{row.client_name}</strong>
            {row.hostname ? ` on ${row.hostname}` : ""} now has <strong>{scope}</strong> access as <strong>{user.username}</strong>.
          </p>
          <p class="muted">You can close this tab and return to your agent — it picks up the token within a few seconds.</p>
          <p>
            <a class="btn" href="/settings/tokens">
              Manage tokens
            </a>
          </p>
        </div>
      </Shell>,
    );
  });
}
