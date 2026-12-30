/** @jsxImportSource hono/jsx */
import type { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import { principal, waitUntil } from "../lib/ctx";
import * as S from "../lib/services";
import { HttpError, repoStub } from "../lib/services";
import { getBranchRules, getCollaborators, getUserByName, now, parseJsonArray, type Webhook, type User, listReposForUser } from "../lib/db";
import { encrypt } from "../lib/crypto";
import { lfsUsage } from "../lib/lfs";
import { humanSize } from "./code";
import { createToken } from "../api";
import { PLUGIN_MARKETPLACE } from "../agents-md";
import { deliverOne } from "../lib/events";
import { Icon, Time, Layout, Flash } from "./components";
import { type RV, repoView, RepoPage, redirect, getRefs, flashFrom } from "./common";

function SettingsNav({ base, on }: { base: string; on: string }) {
  const items: [string, string, string][] = [
    ["general", "General", "settings"],
    ["branches", "Branches & privacy", "branch"],
    ["collaborators", "Collaborators", "users"],
    ["webhooks", "Webhooks", "link"],
    ["mirror", "Mirroring", "refresh"],
    ["danger", "Danger zone", "alert"],
  ];
  return (
    <nav>
      {items.map(([k, l, i]) => (
        <a href={`${base}/settings/${k}`} class={on === k ? "on" : ""}>
          <Icon name={i} /> {l}
        </a>
      ))}
    </nav>
  );
}

async function settingsPage(v: RV, section: string) {
  const repo = v.rc.repo;
  const base = v.base;
  let content;
  if (section === "general") {
    const refs = await getRefs(v);
    const lfs = await lfsUsage(v.c.env, repo.id);
    content = (
      <>
        <form method="post" action={`${base}/settings/general`} class="box">
          <div class="box-head">
            <strong>General</strong>
          </div>
          <div class="box-body">
            <div class="field">
              <label>Repository name</label>
              <input type="text" name="name" value={repo.name} required />
              <div class="hint">Renaming changes the web and clone URLs. Existing clones must update their remote.</div>
            </div>
            <div class="field">
              <label>Description</label>
              <input type="text" name="description" value={repo.description} />
            </div>
            <div class="field">
              <label>Default branch</label>
              <select name="default_branch">
                {refs.branches.map((b) => (
                  <option selected={b.name === repo.default_branch}>{b.name}</option>
                ))}
                {!refs.branches.length ? <option>{repo.default_branch}</option> : null}
              </select>
            </div>
            <div class="field">
              <label>Visibility</label>
              <label class="radio-card">
                <input type="radio" name="visibility" value="private" checked={repo.visibility === "private"} />
                <span>
                  <Icon name="lock" /> <strong>Private</strong>
                  <br />
                  <span class="small muted">Only you and collaborators can see and clone this repository.</span>
                </span>
              </label>
              <label class="radio-card">
                <input type="radio" name="visibility" value="public" checked={repo.visibility === "public"} />
                <span>
                  <Icon name="globe" /> <strong>Public</strong>
                  <br />
                  <span class="small muted">
                    Anyone can clone it anonymously and browse it at <code>/{repo.owner}/{repo.name}</code> without signing in — except private branches.
                  </span>
                </span>
              </label>
            </div>
            <label class="check">
              <input type="checkbox" name="archived" value="1" checked={!!repo.archived} /> Archived (read-only: pushes and edits are rejected)
            </label>
            <label class="check">
              <input type="checkbox" name="lfs" value="1" checked={!!repo.lfs_enabled} /> Git LFS (accept large files up to 500 MB each)
            </label>
            <div class="hint">
              {lfs.files ? `${lfs.files} ${lfs.files === 1 ? "file" : "files"}, ${humanSize(lfs.bytes)} stored. ` : ""}
              Only files chosen with <code>git lfs track</code> are stored there. Turning this off stops new uploads; stored files stay available.
            </div>
            <button class="btn primary mt16" type="submit">
              Save
            </button>
          </div>
        </form>
      </>
    );
  } else if (section === "branches") {
    const rules = await getBranchRules(v.c.env, repo.id);
    content = (
      <>
        <form method="post" action={`${base}/settings/private`} class="box">
          <div class="box-head">
            <Icon name="eyeOff" /> <strong>Private branches</strong>
          </div>
          <div class="box-body">
            <p class="muted">
              In a public repository, branches matching these patterns are hidden from everyone who isn't a collaborator — in the web UI, in <code>git ls-remote</code>, and in clones/fetches (their commits can't be fetched by SHA either, unless they're also reachable from a public branch).
            </p>
            <div class="field">
              <label>Patterns (one per line)</label>
              <textarea name="patterns" rows={5} style="min-height:100px;font-family:var(--mono)" placeholder={"private/*\nwip-*\nrelease-candidate"}>
                {parseJsonArray(repo.private_branches).join("\n")}
              </textarea>
              <div class="hint">
                <code>*</code> matches within a path segment, <code>**</code> across segments. Patterns are matched against branch names (e.g. <code>private/*</code>) or full refs (<code>refs/tags/internal-*</code>).
              </div>
            </div>
            <button class="btn primary" type="submit">
              Save private branches
            </button>
          </div>
        </form>
        <div class="box mt16">
          <div class="box-head">
            <Icon name="shield" /> <strong>Branch protection</strong>
          </div>
          <table class="simple">
            <tr>
              <th>Pattern</th>
              <th>Force push</th>
              <th>Deletion</th>
              <th>Require merge request</th>
              <th></th>
            </tr>
            {rules.map((r) => (
              <tr>
                <td class="mono">{r.pattern}</td>
                <td>{r.allow_force_push ? "allowed" : "blocked"}</td>
                <td>{r.allow_delete ? "allowed" : "blocked"}</td>
                <td>{r.require_mr ? "yes (admins may bypass)" : "no"}</td>
                <td>
                  <form method="post" action={`${base}/settings/protect/${r.id}/delete`}>
                    <button class="btn sm danger" type="submit">
                      Remove
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </table>
          <form method="post" action={`${base}/settings/protect`} class="box-body row wrap" style="border-top:1px solid var(--border2)">
            <input type="text" name="pattern" placeholder={repo.default_branch} required />
            <label class="check" style="margin:0">
              <input type="checkbox" name="allow_force_push" value="1" /> allow force push
            </label>
            <label class="check" style="margin:0">
              <input type="checkbox" name="allow_delete" value="1" /> allow deletion
            </label>
            <label class="check" style="margin:0">
              <input type="checkbox" name="require_mr" value="1" /> require merge request
            </label>
            <button class="btn" type="submit">
              Add rule
            </button>
          </form>
        </div>
      </>
    );
  } else if (section === "collaborators") {
    const collabs = await getCollaborators(v.c.env, repo.id);
    content = (
      <div class="box">
        <div class="box-head">
          <strong>Collaborators</strong>
        </div>
        <div class="list">
          <div class="item">
            <strong>{repo.owner}</strong> <span class="badge">owner</span>
          </div>
          {collabs.map((u) => (
            <div class="item" style="align-items:center">
              <strong class="grow">{u.username}</strong>
              <form method="post" action={`${base}/settings/collaborators`} class="row" data-autosubmit>
                <input type="hidden" name="username" value={u.username} />
                <select name="role">
                  {["read", "write", "admin"].map((r) => (
                    <option selected={u.role === r}>{r}</option>
                  ))}
                </select>
              </form>
              <form method="post" action={`${base}/settings/collaborators/remove`}>
                <input type="hidden" name="username" value={u.username} />
                <button class="btn sm danger" type="submit">
                  Remove
                </button>
              </form>
            </div>
          ))}
        </div>
        <form method="post" action={`${base}/settings/collaborators`} class="box-body row" style="border-top:1px solid var(--border2)">
          <input type="text" name="username" placeholder="username" required />
          <select name="role">
            <option>read</option>
            <option selected>write</option>
            <option>admin</option>
          </select>
          <button class="btn primary" type="submit">
            Add collaborator
          </button>
          <span class="small muted">Users appear after their first sign-in through Cloudflare Access.</span>
        </form>
      </div>
    );
  } else if (section === "webhooks") {
    const hooks = (await v.c.env.DB.prepare("SELECT * FROM webhooks WHERE repo_id = ? ORDER BY id").bind(repo.id).all<Webhook>()).results;
    const deliveries = hooks.length
      ? (await v.c.env.DB.prepare(`SELECT * FROM webhook_deliveries WHERE webhook_id IN (${hooks.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 30`).bind(...hooks.map((h) => h.id)).all<{ id: number; webhook_id: number; event: string; status: number | null; error: string | null; duration_ms: number; created_at: number; response: string }>()).results
      : [];
    const EVENTS = ["push", "issues", "issue_comment", "merge_request"];
    content = (
      <>
        <div class="box">
          <div class="box-head">
            <strong>Webhooks</strong>
          </div>
          <div class="list">
            {!hooks.length ? <div class="empty small">No webhooks yet.</div> : null}
            {hooks.map((h) => (
              <div class="item" style="align-items:center">
                <span class={`badge ${h.active ? "open" : ""}`}>{h.active ? "active" : "inactive"}</span>
                <span class="mono grow ellipsis">{h.url}</span>
                <span class="small muted">{parseJsonArray(h.events).join(", ")}</span>
                <form method="post" action={`${base}/settings/webhooks/${h.id}/test`}>
                  <button class="btn sm" type="submit">
                    Send ping
                  </button>
                </form>
                <form method="post" action={`${base}/settings/webhooks/${h.id}/toggle`}>
                  <button class="btn sm" type="submit">
                    {h.active ? "Disable" : "Enable"}
                  </button>
                </form>
                <form method="post" action={`${base}/settings/webhooks/${h.id}/delete`} data-confirm="Delete this webhook?">
                  <button class="btn sm danger" type="submit">
                    <Icon name="trash" />
                  </button>
                </form>
              </div>
            ))}
          </div>
          <form method="post" action={`${base}/settings/webhooks`} class="box-body" style="border-top:1px solid var(--border2)">
            <div class="field">
              <label>Payload URL</label>
              <input type="url" name="url" placeholder="https://example.com/hooks/habegit" required />
            </div>
            <div class="field">
              <label>Secret</label>
              <input type="text" name="secret" placeholder="optional — signs payloads with HMAC-SHA256" />
              <div class="hint">
                Sent as <code>X-Habegit-Signature-256: sha256=&lt;hex&gt;</code>. Event name in <code>X-Habegit-Event</code>.
              </div>
            </div>
            <div class="field">
              <label>Events</label>
              <div class="row wrap gap16">
                {EVENTS.map((e) => (
                  <label class="check" style="margin:0">
                    <input type="checkbox" name="events" value={e} checked={e === "push"} /> {e}
                  </label>
                ))}
                <label class="check" style="margin:0">
                  <input type="checkbox" name="events" value="*" /> everything
                </label>
              </div>
            </div>
            <button class="btn primary" type="submit">
              Add webhook
            </button>
          </form>
        </div>
        {deliveries.length ? (
          <div class="box mt16">
            <div class="box-head">
              <strong>Recent deliveries</strong>
            </div>
            <table class="simple">
              <tr>
                <th>When</th>
                <th>Event</th>
                <th>Status</th>
                <th>Time</th>
                <th>Response</th>
              </tr>
              {deliveries.map((d) => (
                <tr>
                  <td>
                    <Time ts={d.created_at} />
                  </td>
                  <td>{d.event}</td>
                  <td>{d.status ? <span class={`badge ${d.status < 300 ? "open" : "mr-closed"}`}>{d.status}</span> : <span class="badge mr-closed">{d.error ?? "error"}</span>}</td>
                  <td>{d.duration_ms} ms</td>
                  <td class="mono small ellipsis" style="max-width:280px">
                    {d.response?.slice(0, 120)}
                  </td>
                </tr>
              ))}
            </table>
          </div>
        ) : null}
      </>
    );
  } else if (section === "mirror") {
    content = (
      <div class="box">
        <div class="box-head">
          <Icon name="refresh" /> <strong>Push mirror</strong>
        </div>
        <form method="post" action={`${base}/settings/mirror`} class="box-body">
          {repo.lfs_enabled ? (
            <p class="small muted">
              This repository uses Git LFS. The mirror does not transfer LFS files, and GitHub rejects pushes that refer to LFS files it does not have.
            </p>
          ) : null}
          <p class="muted">After every push, habeGit force-pushes all branches and tags to this remote (e.g. a GitHub repository) and removes branches that were deleted here.</p>
          <div class="field">
            <label>Remote URL</label>
            <input type="url" name="url" value={repo.mirror_url ?? ""} placeholder="https://github.com/you/repo.git" />
          </div>
          <div class="field">
            <label>Access token</label>
            <input type="password" name="token" placeholder={repo.mirror_auth ? "•••••••• (stored, leave empty to keep)" : "GitHub fine-grained token with Contents: read & write"} autocomplete="off" />
            <div class="hint">Stored encrypted. For non-GitHub remotes use <code>username:password</code>.</div>
          </div>
          <label class="check">
            <input type="checkbox" name="include_private" value="1" checked={!!repo.mirror_private} /> Also mirror private branches
          </label>
          <div class="row mt16">
            <button class="btn primary" type="submit">
              Save mirror
            </button>
            {repo.mirror_url ? (
              <button class="btn" type="submit" name="sync" value="1">
                Save & sync now
              </button>
            ) : null}
            {repo.mirror_url ? (
              <button class="btn danger" type="submit" name="remove" value="1">
                Remove mirror
              </button>
            ) : null}
          </div>
          {repo.mirror_status ? (
            <p class="small mt16">
              Last sync <Time ts={repo.mirror_at} />: <code>{repo.mirror_status}</code>
            </p>
          ) : null}
        </form>
      </div>
    );
  } else {
    content = (
      <div class="box danger-zone">
        <div class="box-head">Danger zone</div>
        <form method="post" action={`${base}/settings/delete`} class="box-body" data-confirm="This permanently deletes the repository, its issues and merge requests. Continue?">
          <p>
            Deleting <strong>{repo.owner}/{repo.name}</strong> removes all git data, issues, merge requests, milestones and webhooks. This cannot be undone.
          </p>
          <div class="field">
            <label>
              Type <code>{repo.name}</code> to confirm
            </label>
            <input type="text" name="confirm" required pattern={repo.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} />
          </div>
          <button class="btn danger" type="submit">
            Delete this repository
          </button>
        </form>
      </div>
    );
  }
  return RepoPage(
    v,
    "settings",
    "Settings",
    <div class="settings">
      <SettingsNav base={base} on={section} />
      <div>{content}</div>
    </div>,
  );
}

function UserSettingsNav({ on, user }: { on: string; user: User }) {
  return (
    <nav>
      <a href="/settings/profile" class={on === "profile" ? "on" : ""}>
        <Icon name="user" /> Profile
      </a>
      <a href="/settings/tokens" class={on === "tokens" ? "on" : ""}>
        <Icon name="key" /> Access tokens
      </a>
      <a href="/settings/claude" class={on === "claude" ? "on" : ""}>
        <Icon name="terminal" /> Claude Code
      </a>
      {user.is_admin ? (
        <a href="/admin" class={on === "admin" ? "on" : ""}>
          <Icon name="shield" /> Administration
        </a>
      ) : null}
    </nav>
  );
}

async function requireUser(c: C) {
  const p = await principal(c);
  if (!p.user) throw new HttpError(401, "Sign in required");
  return p.user;
}

async function tokensPage(c: C, fresh?: { token: string; name: string }) {
  const user = await requireUser(c);
  const tokens = (await c.env.DB.prepare("SELECT * FROM tokens WHERE user_id = ? ORDER BY created_at DESC").bind(user.id).all<{ id: string; name: string; prefix: string; scope: string; repo_ids: string | null; created_at: number; last_used_at: number | null; expires_at: number | null; source: string | null }>()).results;
  const repos = await listReposForUser(c.env, user, {});
  const byId = new Map(repos.map((r) => [r.id, `${r.owner}/${r.name}`]));
  return c.html(
    <Layout title="Access tokens" user={user}>
      <main class="wrap-page">
        <Flash msg={flashFrom(c)} />
        <div class="settings">
          <UserSettingsNav on="tokens" user={user} />
          <div>
            {fresh ? (
              <div class="flash ok">
                <p>
                  <strong>Token “{fresh.name}” created.</strong> Copy it now — it won't be shown again.
                </p>
                <div class="copy-row">
                  <input type="text" readonly value={fresh.token} class="mono" />
                  <button class="btn" type="button" data-copy={fresh.token}>
                    <Icon name="copy" /> Copy
                  </button>
                </div>
                <pre class="secret small mt8" style="user-select:text">{`git clone https://x:${fresh.token}@${new URL(c.env.PUBLIC_URL).host}/git/OWNER/REPO.git\n# or store it once:\ngit config --global credential.${c.env.PUBLIC_URL}.username token\n# and enter the token as password when git asks.
# Public repos with private branches: send credentials up front (git >= 2.46)
git config --global http.${c.env.PUBLIC_URL}/.proactiveAuth basic
# or, for any git version:
git config --global http.${c.env.PUBLIC_URL}/.extraHeader "X-Habegit-Token: ${fresh.token}"`}</pre>
              </div>
            ) : null}
            <div class="box">
              <div class="box-head">
                <strong>Personal access tokens</strong>
                <span class="small muted">— for git over HTTPS, the REST API and the MCP server. Not behind Cloudflare Access.</span>
              </div>
              <div class="list">
                {!tokens.length ? <div class="empty small">No tokens yet.</div> : null}
                {tokens.map((t) => (
                  <div class="item" style="align-items:center">
                    <Icon name="key" />
                    <div class="grow">
                      <strong>{t.name}</strong> <span class="badge">{t.scope}</span> <code class="small">{t.prefix}…</code>{t.source === "device" ? <span class="badge">device login</span> : null}
                      <div class="small muted">
                        Created <Time ts={t.created_at} /> · last used <Time ts={t.last_used_at} /> · {t.expires_at ? (t.expires_at < now() ? <strong style="color:var(--red)">expired</strong> : <>expires {new Date(t.expires_at * 1000).toISOString().slice(0, 10)}</>) : "never expires"}
                        {t.repo_ids ? <> · only {parseJsonArray(t.repo_ids).map((id) => byId.get(id) ?? "deleted repo").join(", ")}</> : " · all repositories"}
                      </div>
                    </div>
                    <form method="post" action={`/settings/tokens/${t.id}/delete`} data-confirm={`Revoke token ${t.name}?`}>
                      <button class="btn sm danger" type="submit">
                        Revoke
                      </button>
                    </form>
                  </div>
                ))}
              </div>
            </div>
            <form method="post" action="/settings/tokens" class="box mt16">
              <div class="box-head">
                <strong>Generate new token</strong>
              </div>
              <div class="box-body">
                <div class="field">
                  <label>Name</label>
                  <input type="text" name="name" placeholder="e.g. laptop, claude-cloud, ci" required />
                </div>
                <div class="field">
                  <label>Scope</label>
                  <select name="scope">
                    <option value="read">read — clone/fetch, read API</option>
                    <option value="write" selected>
                      write — push, create issues and merge requests
                    </option>
                    <option value="admin">admin — also repository settings and tokens</option>
                  </select>
                </div>
                <div class="field">
                  <label>Expiration</label>
                  <select name="expires">
                    <option value="">Never (long-lived)</option>
                    <option value="30">30 days</option>
                    <option value="90">90 days</option>
                    <option value="365">1 year</option>
                  </select>
                </div>
                <div class="field">
                  <label>Repository access</label>
                  <select name="repos" multiple size={Math.min(8, Math.max(3, repos.length))} style="width:100%">
                    {repos.map((r) => (
                      <option value={r.id}>
                        {r.owner}/{r.name}
                      </option>
                    ))}
                  </select>
                  <div class="hint">Select nothing for access to all your repositories (including ones created later).</div>
                </div>
                <button class="btn primary" type="submit">
                  Generate token
                </button>
              </div>
            </form>
          </div>
        </div>
      </main>
    </Layout>,
  );
}

async function profilePage(c: C) {
  const user = await requireUser(c);
  return c.html(
    <Layout title="Profile" user={user}>
      <main class="wrap-page">
        <Flash msg={flashFrom(c)} />
        <div class="settings">
          <UserSettingsNav on="profile" user={user} />
          <form method="post" action="/settings/profile" class="box">
            <div class="box-head">
              <strong>Profile</strong>
            </div>
            <div class="box-body">
              <div class="field">
                <label>Username</label>
                <input type="text" name="username" value={user.username} required pattern="[A-Za-z0-9][A-Za-z0-9-]{0,38}" />
                <div class="hint">Changing it changes all your repository URLs.</div>
              </div>
              <div class="field">
                <label>Display name (used as commit author for web edits)</label>
                <input type="text" name="display_name" value={user.display_name ?? ""} />
              </div>
              <div class="field">
                <label>Email</label>
                <input type="text" value={user.email ?? ""} disabled />
                <div class="hint">From your Cloudflare Access identity.</div>
              </div>
              <button class="btn primary" type="submit">
                Save
              </button>
            </div>
          </form>
        </div>
      </main>
    </Layout>,
  );
}

async function claudePage(c: C, fresh?: string) {
  const user = await requireUser(c);
  const host = new URL(c.env.PUBLIC_URL).host;
  const env = `HABEGIT_URL=${c.env.PUBLIC_URL}\nHABEGIT_TOKEN=${fresh ?? "hbg_…your token…"}\n# optional: repositories to clone at session start\nHABEGIT_REPOS=${user.username}/my-repo`;
  return c.html(
    <Layout title="Claude Code setup" user={user}>
      <main class="wrap-page">
        <div class="settings">
          <UserSettingsNav on="claude" user={user} />
          <div>
            <div class="box">
              <div class="box-head">
                <Icon name="terminal" /> <strong>Connect a coding agent</strong>
              </div>
              <div class="box-body markdown-body compact">
                <p>Tell your agent (Claude Code, Codex, …):</p>
                <pre style="user-select:all">{`Set up habeGit from ${c.env.PUBLIC_URL}/AGENTS.md`}</pre>
                <p>
                  It reads the public <a href="/AGENTS.md" target="_blank">setup guide</a>, opens this site in your browser to approve a sign-in code, configures git, installs the Claude Code plugin (<code>{PLUGIN_MARKETPLACE}</code>) and can then create repositories for you. Approved devices appear under <a href="/settings/tokens">Access tokens</a>.
                </p>
              </div>
            </div>
            <div class="box mt16">
              <div class="box-head">
                <Icon name="globe" /> <strong>Claude Code cloud sessions</strong>
              </div>
              <div class="box-body markdown-body compact">
                <ol>
                  <li>
                    <strong>Plugin</strong>: <a href="https://claude.ai/customize/plugins" target="_blank" rel="noopener">claude.ai/customize/plugins</a> → <em>Add marketplace</em> → <code>{PLUGIN_MARKETPLACE}</code>, then enable <code>habegit</code>.
                  </li>
                  <li>
                    <strong>Network</strong>: in the cloud environment settings add <code>{host}</code> to the allowed domains.
                  </li>
                  <li>
                    <strong>Token</strong>: without one, Claude signs in per session (you approve a link on any device). For a permanent setup add these environment variables:
                    <form method="post" action="/settings/claude" class="row mt8 mb8">
                      <button class="btn primary sm" type="submit">
                        <Icon name="key" /> Generate a token for Claude
                      </button>
                      <span class="small muted">write scope, never expires, revocable under Access tokens</span>
                    </form>
                    <pre style="user-select:text">{env}</pre>
                    …or, so the token never enters the VM, a <em>network secret</em> for <code>{host}</code> with header <code>Authorization</code>, prefix <code>Bearer</code>.
                  </li>
                  <li>
                    Start a session. The plugin configures git, clones <code>HABEGIT_REPOS</code> into <code>~/habegit/</code> and connects the habeGit MCP server. <code>git push -o mr.create</code> opens a merge request.
                  </li>
                </ol>
              </div>
            </div>
            <div class="box mt16">
              <div class="box-head">
                <strong>Endpoints</strong>
              </div>
              <table class="simple">
                <tr>
                  <td>Git (smart HTTP)</td>
                  <td class="mono">{c.env.PUBLIC_URL}/git/&lt;owner&gt;/&lt;repo&gt;.git</td>
                </tr>
                <tr>
                  <td>REST API</td>
                  <td class="mono">{c.env.PUBLIC_URL}/api/v1</td>
                </tr>
                <tr>
                  <td>MCP (streamable HTTP)</td>
                  <td class="mono">{c.env.PUBLIC_URL}/mcp</td>
                </tr>
              </table>
            </div>
          </div>
        </div>
      </main>
    </Layout>,
  );
}

async function adminPage(c: C) {
  const user = await requireUser(c);
  if (!user.is_admin) throw new HttpError(403, "Admins only");
  const users = (await c.env.DB.prepare("SELECT u.*, (SELECT COUNT(*) FROM repos r WHERE r.owner_id = u.id) AS repos FROM users u ORDER BY created_at").all<User & { repos: number }>()).results;
  const stats = await c.env.DB.prepare("SELECT (SELECT COUNT(*) FROM repos) AS repos, (SELECT COUNT(*) FROM issues) AS issues, (SELECT COUNT(*) FROM merge_requests) AS mrs, (SELECT COUNT(*) FROM tokens) AS tokens").first<Record<string, number>>();
  return c.html(
    <Layout title="Administration" user={user}>
      <main class="wrap-page">
        <Flash msg={flashFrom(c)} />
        <div class="settings">
          <UserSettingsNav on="admin" user={user} />
          <div>
            <div class="stat-cards">
              {Object.entries(stats ?? {}).map(([k, val]) => (
                <div class="stat-card">
                  <div class="v">{val}</div>
                  <div class="k">{k}</div>
                </div>
              ))}
            </div>
            <div class="box">
              <div class="box-head">
                <strong>Users</strong>
                <span class="small muted">Users are created on first sign-in via Cloudflare Access. Cloudflare Access service tokens act as the first admin.</span>
              </div>
              <table class="simple">
                <tr>
                  <th>User</th>
                  <th>Email</th>
                  <th>Repos</th>
                  <th>Joined</th>
                  <th>Role</th>
                </tr>
                {users.map((u) => (
                  <tr>
                    <td>
                      <a href={`/${u.username}`}>{u.username}</a>
                    </td>
                    <td>{u.email}</td>
                    <td>{u.repos}</td>
                    <td>
                      <Time ts={u.created_at} />
                    </td>
                    <td>
                      <form method="post" action="/admin/role" class="row">
                        <input type="hidden" name="id" value={u.id} />
                        <span class={`badge ${u.is_admin ? "open" : ""}`}>{u.is_admin ? "admin" : "user"}</span>
                        {u.id !== user.id ? (
                          <button class="btn sm" type="submit" name="admin" value={u.is_admin ? "0" : "1"}>
                            {u.is_admin ? "Revoke admin" : "Make admin"}
                          </button>
                        ) : null}
                      </form>
                    </td>
                  </tr>
                ))}
              </table>
            </div>
          </div>
        </div>
      </main>
    </Layout>,
  );
}

export function registerSettingsRoutes(app: Hono<AppEnv>) {
  const R = "/:owner/:repo/settings";
  app.get(R, async (c) => c.redirect(`/${c.req.param("owner")}/${c.req.param("repo")}/settings/general`));
  app.get(`${R}/:section`, async (c) => settingsPage(await repoView(c, false, "admin"), c.req.param("section")));
  app.post(`${R}/general`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    const name = String(f.get("name") ?? v.rc.repo.name).trim();
    if (name !== v.rc.repo.name) {
      if (!S.validRepoName(name)) return redirect(c, `${v.base}/settings/general`, { err: "Invalid repository name" });
      const clash = await c.env.DB.prepare("SELECT 1 FROM repos WHERE owner_id = ? AND name = ? AND id != ?").bind(v.rc.repo.owner_id, name, v.rc.repo.id).first();
      if (clash) return redirect(c, `${v.base}/settings/general`, { err: "Name already taken" });
    }
    const db = String(f.get("default_branch") ?? v.rc.repo.default_branch);
    const stub = repoStub(c.env, v.rc.repo);
    if (db !== v.rc.repo.default_branch) {
      if (!(await stub.rpcRefs([])).branches.some((b) => b.name === db)) return redirect(c, `${v.base}/settings/general`, { err: `Branch '${db}' does not exist` });
      await stub.rpcSetHead(db);
    }
    await c.env.DB.prepare("UPDATE repos SET name = ?, description = ?, visibility = ?, default_branch = ?, archived = ?, lfs_enabled = ?, updated_at = ? WHERE id = ?")
      .bind(name, String(f.get("description") ?? ""), f.get("visibility") === "public" ? "public" : "private", db, f.get("archived") ? 1 : 0, f.get("lfs") ? 1 : 0, now(), v.rc.repo.id)
      .run();
    return redirect(c, `/${v.rc.repo.owner}/${name}/settings/general`, { ok: "Settings saved" });
  });
  app.post(`${R}/private`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    const patterns = String(f.get("patterns") ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    await c.env.DB.prepare("UPDATE repos SET private_branches = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(patterns), now(), v.rc.repo.id).run();
    if (patterns.length && v.rc.repo.default_branch && patterns.some((p) => p === v.rc.repo.default_branch)) return redirect(c, `${v.base}/settings/branches`, { err: "Saved — note: the default branch is now private, so anonymous visitors will see an empty repository." });
    return redirect(c, `${v.base}/settings/branches`, { ok: "Private branches saved" });
  });
  app.post(`${R}/protect`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    if (!String(f.get("pattern") ?? "").trim()) return redirect(c, `${v.base}/settings/branches`, { err: "Enter a branch name or pattern" });
    await c.env.DB.prepare("INSERT INTO branch_rules (repo_id, pattern, allow_force_push, allow_delete, require_mr) VALUES (?, ?, ?, ?, ?)")
      .bind(v.rc.repo.id, String(f.get("pattern") ?? "").trim(), f.get("allow_force_push") ? 1 : 0, f.get("allow_delete") ? 1 : 0, f.get("require_mr") ? 1 : 0)
      .run();
    return redirect(c, `${v.base}/settings/branches`, { ok: "Rule added" });
  });
  app.post(`${R}/protect/:id/delete`, async (c) => {
    const v = await repoView(c, false, "admin");
    await c.env.DB.prepare("DELETE FROM branch_rules WHERE id = ? AND repo_id = ?").bind(parseInt(c.req.param("id"), 10), v.rc.repo.id).run();
    return redirect(c, `${v.base}/settings/branches`, { ok: "Rule removed" });
  });
  app.post(`${R}/collaborators`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    const u = await getUserByName(c.env, String(f.get("username") ?? "").trim());
    if (!u) return redirect(c, `${v.base}/settings/collaborators`, { err: "No such user (they must sign in once first)" });
    const role = ["read", "write", "admin"].includes(String(f.get("role"))) ? String(f.get("role")) : "write";
    await c.env.DB.prepare("INSERT INTO collaborators (repo_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT(repo_id, user_id) DO UPDATE SET role = excluded.role").bind(v.rc.repo.id, u.id, role).run();
    return redirect(c, `${v.base}/settings/collaborators`, { ok: `${u.username} is now ${role}` });
  });
  app.post(`${R}/collaborators/remove`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    const u = await getUserByName(c.env, String(f.get("username") ?? ""));
    if (u) await c.env.DB.prepare("DELETE FROM collaborators WHERE repo_id = ? AND user_id = ?").bind(v.rc.repo.id, u.id).run();
    return redirect(c, `${v.base}/settings/collaborators`, { ok: "Removed" });
  });
  app.post(`${R}/webhooks`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    const url = String(f.get("url") ?? "");
    if (!URL.canParse(url) || !/^https?:\/\//.test(url)) return redirect(c, `${v.base}/settings/webhooks`, { err: "Invalid URL" });
    const secret = String(f.get("secret") ?? "");
    const events = f.getAll("events").map(String);
    await c.env.DB.prepare("INSERT INTO webhooks (repo_id, url, secret, events, active, created_at) VALUES (?, ?, ?, ?, 1, ?)")
      .bind(v.rc.repo.id, url, secret ? await encrypt(c.env.ENCRYPTION_KEY, secret) : null, JSON.stringify(events.length ? events : ["push"]), now())
      .run();
    return redirect(c, `${v.base}/settings/webhooks`, { ok: "Webhook added" });
  });
  app.post(`${R}/webhooks/:id/:op`, async (c) => {
    const v = await repoView(c, false, "admin");
    const id = parseInt(c.req.param("id"), 10);
    const h = await c.env.DB.prepare("SELECT * FROM webhooks WHERE id = ? AND repo_id = ?").bind(id, v.rc.repo.id).first<Webhook>();
    if (!h) throw new HttpError(404, "Webhook not found");
    const op = c.req.param("op");
    if (op === "delete") await c.env.DB.prepare("DELETE FROM webhooks WHERE id = ?").bind(id).run();
    else if (op === "toggle") await c.env.DB.prepare("UPDATE webhooks SET active = 1 - active WHERE id = ?").bind(id).run();
    else if (op === "test") {
      const body = JSON.stringify({ event: "ping", zen: "Keep it logically awesome.", hook_id: id, repository: { full_name: `${v.rc.repo.owner}/${v.rc.repo.name}` } });
      c.executionCtx.waitUntil(deliverOne(c.env, h, "ping", body));
    }
    return redirect(c, `${v.base}/settings/webhooks`, { ok: op === "test" ? "Ping sent — refresh to see the delivery" : "Updated" });
  });
  app.post(`${R}/mirror`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    if (f.get("remove")) {
      await c.env.DB.prepare("UPDATE repos SET mirror_url = NULL, mirror_auth = NULL, mirror_status = NULL WHERE id = ?").bind(v.rc.repo.id).run();
      return redirect(c, `${v.base}/settings/mirror`, { ok: "Mirror removed" });
    }
    const url = String(f.get("url") ?? "").trim();
    if (url && !S.validRemoteUrl(url)) return redirect(c, `${v.base}/settings/mirror`, { err: "Mirror URL must use https" });
    const token = String(f.get("token") ?? "");
    // a stored credential only stays with the same host; a new host needs the token entered again
    const sameHost = (() => {
      try {
        return !!v.rc.repo.mirror_url && new URL(url).origin === new URL(v.rc.repo.mirror_url).origin;
      } catch {
        return false;
      }
    })();
    const auth = token ? await encrypt(c.env.ENCRYPTION_KEY, token) : sameHost ? v.rc.repo.mirror_auth : null;
    await c.env.DB.prepare("UPDATE repos SET mirror_url = ?, mirror_auth = ?, mirror_private = ? WHERE id = ?").bind(url || null, url ? auth : null, f.get("include_private") ? 1 : 0, v.rc.repo.id).run();
    if (f.get("sync") && url) S.emit(c.env, waitUntil(c), { kind: "mirror", repoId: v.rc.repo.id });
    return redirect(c, `${v.base}/settings/mirror`, { ok: f.get("sync") ? "Saved — sync started" : "Mirror saved" });
  });
  app.post(`${R}/delete`, async (c) => {
    const v = await repoView(c, false, "admin");
    const f = await c.req.formData();
    if (String(f.get("confirm")) !== v.rc.repo.name) return redirect(c, `${v.base}/settings/danger`, { err: "Confirmation did not match" });
    await S.deleteRepo(c.env, v.rc.repo);
    return redirect(c, "/", { ok: `Deleted ${v.rc.repo.owner}/${v.rc.repo.name}` });
  });

  app.get("/settings", (c) => c.redirect("/settings/profile"));
  app.get("/settings/tokens", (c) => tokensPage(c));
  app.post("/settings/tokens", async (c) => {
    const user = await requireUser(c);
    const f = await c.req.formData();
    const exp = f.get("expires") ? parseInt(String(f.get("expires")), 10) : null;
    const name = String(f.get("name") ?? "");
    const repos = f.getAll("repos").map(String);
    const allowed = new Set((await listReposForUser(c.env, user, {})).map((r) => r.id));
    const t = await createToken(c, user.id, name, String(f.get("scope") ?? "write"), exp, repos.filter((r) => allowed.has(r)));
    return tokensPage(c, { token: t.token, name });
  });
  app.post("/settings/tokens/:id/delete", async (c) => {
    const user = await requireUser(c);
    await c.env.DB.prepare("DELETE FROM tokens WHERE id = ? AND user_id = ?").bind(c.req.param("id"), user.id).run();
    return redirect(c, "/settings/tokens", { ok: "Token revoked" });
  });
  app.get("/settings/profile", (c) => profilePage(c));
  app.post("/settings/profile", async (c) => {
    const user = await requireUser(c);
    const f = await c.req.formData();
    const username = String(f.get("username") ?? user.username).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(username) || (await import("../lib/auth")).RESERVED.has(username.toLowerCase())) return redirect(c, "/settings/profile", { err: "Invalid username" });
    const clash = await c.env.DB.prepare("SELECT 1 FROM users WHERE username = ? AND id != ?").bind(username, user.id).first();
    if (clash) return redirect(c, "/settings/profile", { err: "Username taken" });
    await c.env.DB.prepare("UPDATE users SET username = ?, display_name = ? WHERE id = ?").bind(username, String(f.get("display_name") ?? "") || null, user.id).run();
    return redirect(c, "/settings/profile", { ok: "Profile saved" });
  });
  app.get("/settings/claude", (c) => claudePage(c));
  app.post("/settings/claude", async (c) => {
    const user = await requireUser(c);
    const t = await createToken(c, user.id, `claude-code-${new Date().toISOString().slice(0, 10)}`, "write", null, null);
    return claudePage(c, t.token);
  });
  app.get("/admin", (c) => adminPage(c));
  app.post("/admin/role", async (c) => {
    const user = await requireUser(c);
    if (!user.is_admin) throw new HttpError(403, "Admins only");
    const f = await c.req.formData();
    if (String(f.get("id")) !== user.id) await c.env.DB.prepare("UPDATE users SET is_admin = ? WHERE id = ?").bind(f.get("admin") === "1" ? 1 : 0, String(f.get("id"))).run();
    return redirect(c, "/admin", { ok: "Role updated" });
  });
}
