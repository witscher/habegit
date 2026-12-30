/** @jsxImportSource hono/jsx */
import type { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import { principal, waitUntil } from "../lib/ctx";
import * as S from "../lib/services";
import { HttpError } from "../lib/services";
import { listReposForUser, getUserByName, parseJsonArray, type Repo, type User, type MergeRequest } from "../lib/db";
import { readableRepoIds } from "../lib/auth";
import { encrypt } from "../lib/crypto";
import { Icon, Time, Layout, Flash, Avatar } from "./components";
import { redirect, flashFrom, EmptyState } from "./common";
import { IssueRow, Roadmap, RoadmapControls, roadmapWindow } from "./issues";
import { MrRow } from "./mrs";

function RepoItem({ r, publicMode }: { r: Repo; publicMode?: boolean }) {
  const href = `${publicMode ? "/p" : ""}/${r.owner}/${r.name}`;
  return (
    <div class="item">
      <Icon name={r.visibility === "public" ? "book" : "lock"} />
      <div class="grow">
        <div class="row">
          <a href={href} style="font-weight:600">
            {r.owner}/{r.name}
          </a>
          <span class="badge">{r.visibility}</span>
          {r.archived ? <span class="badge lock">archived</span> : null}
          {r.import_status && !r.import_status.startsWith("done") ? <span class="badge">import: {r.import_status}</span> : null}
        </div>
        {r.description ? <div class="small muted">{r.description}</div> : null}
      </div>
      <span class="small muted nowrap">
        Updated <Time ts={r.pushed_at ?? r.updated_at} />
      </span>
    </div>
  );
}

interface ActivityRow {
  kind: string;
  data: string;
  created_at: number;
  actor: string | null;
  owner: string;
  name: string;
}

function ActivityItem({ a }: { a: ActivityRow }) {
  const d = JSON.parse(a.data);
  const repo = `/${a.owner}/${a.name}`;
  const R = (
    <a href={repo} style="font-weight:600">
      {a.owner}/{a.name}
    </a>
  );
  let text;
  switch (a.kind) {
    case "push":
      text = (
        <>
          {d.count ? <>pushed {d.count} commit{d.count === 1 ? "" : "s"} to</> : <>force-pushed</>} <code>{d.branch}</code> in {R}
          {d.commits?.length ? (
            <div class="col mt8" style="gap:2px">
              {d.commits.slice(0, 3).map((c: { oid: string; summary: string }) => (
                <span class="small">
                  <a class="sha" href={`${repo}/commit/${c.oid}`}>{c.oid.slice(0, 8)}</a> {c.summary}
                </span>
              ))}
            </div>
          ) : null}
        </>
      );
      break;
    case "branch.create":
      text = (
        <>
          created branch <a href={`${repo}/tree/${encodeURIComponent(d.branch)}`}><code>{d.branch}</code></a> in {R}
          {d.count ? <span class="muted"> with {d.count} new commit{d.count === 1 ? "" : "s"}</span> : null}
        </>
      );
      break;
    case "branch.delete":
      text = <>deleted branch <code>{d.branch}</code> in {R}</>;
      break;
    case "tag.push":
      text = <>pushed tag <code>{d.tag}</code> to {R}</>;
      break;
    case "issue.open":
      text = <>opened issue <a href={`${repo}/issues/${d.number}`}>#{d.number} {d.title}</a> in {R}</>;
      break;
    case "issue.close":
      text = <>closed issue <a href={`${repo}/issues/${d.number}`}>#{d.number} {d.title}</a> in {R}</>;
      break;
    case "issue.reopen":
      text = <>reopened issue <a href={`${repo}/issues/${d.number}`}>#{d.number}</a> in {R}</>;
      break;
    case "issue.comment":
      text = <>commented on <a href={`${repo}/issues/${d.number}`}>#{d.number}</a> in {R}</>;
      break;
    case "mr.open":
      text = <>opened merge request <a href={`${repo}/merge_requests/${d.number}`}>!{d.number} {d.title}</a> in {R}</>;
      break;
    case "mr.merge":
      text = <>merged <a href={`${repo}/merge_requests/${d.number}`}>!{d.number} {d.title}</a> in {R}</>;
      break;
    case "mr.comment":
      text = <>commented on <a href={`${repo}/merge_requests/${d.number}`}>!{d.number}</a> in {R}</>;
      break;
    case "repo.create":
      text = <>created {R}</>;
      break;
    case "repo.import":
      text = <>imported {R} from {d.url}</>;
      break;
    default:
      text = <>{a.kind} in {R}</>;
  }
  return (
    <div class="item">
      <Avatar name={a.actor ?? "habegit"} size="sm" />
      <div class="grow">
        <strong>{a.actor ?? "habegit"}</strong> {text}
      </div>
      <span class="small muted nowrap">
        <Time ts={a.created_at} />
      </span>
    </div>
  );
}

async function requireUser(c: C): Promise<User> {
  const p = await principal(c);
  if (!p.user) throw new HttpError(401, "Sign in required");
  return p.user;
}

/** What a user pastes into their coding agent to get connected. */
export function agentSnippet(url: string) {
  return `Connect this project to habeGit: read ${url}/AGENTS.md and follow it.
Check what is already set up on this machine first and skip it; if I still need to sign in, show me the link and code to approve.
Then create a private habeGit repository for this project and push it.`;
}

export function AgentSnippet({ url, title }: { url: string; title?: string }) {
  const text = agentSnippet(url);
  return (
    <div class="agent-snippet">
      <div class="as-head">
        <Icon name="terminal" />
        <span class="grow">{title ?? "Copy this into your coding agent"}</span>
        <button class="btn sm primary" type="button" data-copy={text} data-copied="Copied">
          <Icon name="copy" /> Copy
        </button>
      </div>
      <pre class="as-body">{text}</pre>
      <div class="as-foot small muted">
        Works with Claude Code, Codex and any agent that can run shell commands. Short version: <code>Set up habeGit from {url}/AGENTS.md</code>
      </div>
    </div>
  );
}

const FEATURES: [string, string, string][] = [
  ["terminal", "Agent sign-in", "Your agent shows a short code, you approve it in the browser, the agent gets its own revocable token. No copying secrets around."],
  ["branch", "Plain git over HTTPS", "Clone, push and push-to-create with any git client. Open merge requests straight from git push options."],
  ["code", "MCP server and REST API", "31 MCP tools and a REST API for repositories, files, issues, merge requests and the roadmap."],
  ["board", "Issues, board and roadmap", "Agents pick up work from issues, move cards on the board and close issues with Fixes #n."],
  ["mr", "Merge requests", "Review diffs with inline comments, merge, squash or fast-forward — from the UI or from the agent."],
  ["eyeOff", "Private branches", "Public repositories can hide work-in-progress branches from everyone without access."],
];

async function landing(c: C) {
  const base = c.env.PUBLIC_URL.replace(/\/+$/, "");
  const repos = (await listReposForUser(c.env, null, {})).slice(0, 8);
  return c.html(
    <Layout title="Git hosting for coding agents" user={null} nav="home">
      <main class="landing">
        <section class="land-hero">
          <span class="badge">Git hosting built for coding agents</span>
          <h1>Point your agent here. It sets everything up.</h1>
          <p class="lead muted">
            habeGit is a git forge for Claude Code, Codex and other coding agents: repositories, issues, merge requests and a roadmap — running entirely on Cloudflare.
          </p>
          <div class="land-prompt">
            <AgentSnippet url={base} />
          </div>
          <div class="row land-actions" style="justify-content:center">
            <a class="btn primary" href="/AGENTS.md">
              <Icon name="file" /> Read AGENTS.md
            </a>
            <a class="btn" href="/explore">
              <Icon name="compass" /> Explore repositories
            </a>
            <a class="btn" href="/login" data-signin>
              <Icon name="user" /> Sign in
            </a>
          </div>
        </section>

        <section class="land-steps">
          <div class="step">
            <span class="step-n">1</span>
            <h3>Your agent reads the guide</h3>
            <p class="muted">
              <a href="/AGENTS.md">/AGENTS.md</a> is a plain Markdown setup guide: how to sign in, configure git, install the Claude Code plugin and create repositories.
            </p>
          </div>
          <div class="step">
            <span class="step-n">2</span>
            <h3>You approve once</h3>
            <p class="muted">The agent opens a link with a short code. You sign in, check the code and click Authorize. That is the only manual step.</p>
          </div>
          <div class="step">
            <span class="step-n">3</span>
            <h3>Your agent gets to work</h3>
            <p class="muted">It creates repositories, pushes code, opens merge requests and keeps issues up to date — through git, the REST API or MCP.</p>
          </div>
        </section>

        <section class="land-features">
          {FEATURES.map(([icon, title, text]) => (
            <div class="feature">
              <Icon name={icon} />
              <div>
                <strong>{title}</strong>
                <p class="muted small">{text}</p>
              </div>
            </div>
          ))}
        </section>

        <section class="land-repos">
          <div class="row mb8">
            <h2 style="margin:0">Public repositories</h2>
            <a class="right small" href="/explore">
              View all
            </a>
          </div>
          <div class="box list">{repos.length ? repos.map((r) => <RepoItem r={r} />) : <EmptyState icon="book" title="No public repositories yet" />}</div>
        </section>
      </main>
    </Layout>,
  );
}

async function dashboard(c: C) {
  const p = await principal(c);
  if (!p.user) return landing(c);
  const user = p.user;
  const repos = await listReposForUser(c.env, user, {});
  const memberRepos = user.is_admin ? repos : repos.filter((r) => r.owner_id === user.id || r.visibility === "private");
  const ids = memberRepos.map((r) => r.id);
  const [assigned, activity, myMrs] = await Promise.all([
    S.listIssues(c.env, ids, { assignee: user.username, state: "open", limit: 10, sort: "priority" }),
    ids.length
      ? c.env.DB.prepare(`SELECT a.kind, a.data, a.created_at, u.username AS actor, ro.username AS owner, r.name FROM activity a JOIN repos r ON r.id = a.repo_id JOIN users ro ON ro.id = r.owner_id LEFT JOIN users u ON u.id = a.actor_id WHERE a.repo_id IN ${S.IN_JSON} ORDER BY a.id DESC LIMIT 40`)
          .bind(JSON.stringify(ids))
          .all<ActivityRow>()
          .then((r) => r.results)
      : Promise.resolve([] as ActivityRow[]),
    ids.length
      ? c.env.DB.prepare(`SELECT mr.*, COUNT(*) OVER () AS total, ro.username AS repo_owner, r.name AS repo_name, au.username AS author_name FROM merge_requests mr JOIN repos r ON r.id = mr.repo_id JOIN users ro ON ro.id = r.owner_id LEFT JOIN users au ON au.id = mr.author_id WHERE mr.state = 'open' AND mr.repo_id IN ${S.IN_JSON} ORDER BY mr.updated_at DESC LIMIT 10`)
          .bind(JSON.stringify(ids))
          .all<MergeRequest & { repo_owner: string; repo_name: string; total: number }>()
          .then((r) => r.results)
      : Promise.resolve([]),
  ]);
  return c.html(
    <Layout title="Dashboard" user={user} nav="home">
      <main class="wrap-page">
        <Flash msg={flashFrom(c)} />
        {!repos.length ? (
          <div class="hero">
            <h1>Welcome to habeGit, {user.username}</h1>
            <p class="muted">Let your coding agent set things up:</p>
            <div class="land-prompt">
              <AgentSnippet url={c.env.PUBLIC_URL.replace(/\/+$/, "")} />
            </div>
            <p class="muted small">Or do it yourself:</p>
            <div class="row" style="justify-content:center">
              <a class="btn primary" href="/new">
                <Icon name="plus" /> Create a repository
              </a>
              <a class="btn" href="/import">
                <Icon name="upload" /> Import from GitHub
              </a>
              <a class="btn" href="/settings/tokens">
                <Icon name="key" /> Create an access token
              </a>
            </div>
          </div>
        ) : (
          <div class="dash">
            <aside>
              <div class="row mb8">
                <h3 style="margin:0">Repositories</h3>
                <a class="btn sm primary right" href="/new">
                  <Icon name="plus" /> New
                </a>
              </div>
              <input type="search" placeholder="Find a repository…" data-filter-list="#dash-repos" style="width:100%;margin-bottom:8px" />
              <div class="box list repo-list" id="dash-repos">
                {repos.map((r) => (
                  <div class="item" data-filter-text={`${r.owner}/${r.name}`}>
                    <Icon name={r.visibility === "public" ? "book" : "lock"} />
                    <a class="rn ellipsis" href={`/${r.owner}/${r.name}`}>
                      {r.owner}/{r.name}
                    </a>
                  </div>
                ))}
              </div>
            </aside>
            <div>
              <div class="mb16">
                <AgentSnippet url={c.env.PUBLIC_URL.replace(/\/+$/, "")} title="Connect a coding agent — copy this into it" />
              </div>
              <div class="stat-cards">
                <a class="stat-card" href="/issues?assignee=me" style="color:inherit;text-decoration:none">
                  <div class="v">{assigned.total}</div>
                  <div class="k">open issues assigned to you</div>
                </a>
                <a class="stat-card" href="/merge_requests" style="color:inherit;text-decoration:none">
                  <div class="v">{myMrs[0]?.total ?? 0}</div>
                  <div class="k">open merge requests</div>
                </a>
                <a class="stat-card" href="/roadmap" style="color:inherit;text-decoration:none">
                  <div class="v">{repos.length}</div>
                  <div class="k">repositories</div>
                </a>
              </div>
              {assigned.issues.length ? (
                <div class="box mb16">
                  <div class="box-head">
                    <strong>Assigned to you</strong>
                    <a class="right small" href="/issues?assignee=me">
                      View all
                    </a>
                  </div>
                  <div class="list">
                    {assigned.issues.map((i) => (
                      <IssueRow i={i} base="" showRepo />
                    ))}
                  </div>
                </div>
              ) : null}
              {myMrs.length ? (
                <div class="box mb16">
                  <div class="box-head">
                    <strong>Open merge requests</strong>
                  </div>
                  <div class="list">
                    {myMrs.map((m) => (
                      <MrRow m={m} base="" repoLabel />
                    ))}
                  </div>
                </div>
              ) : null}
              <div class="box feed">
                <div class="box-head">
                  <strong>Recent activity</strong>
                </div>
                <div class="list">
                  {activity.length ? activity.map((a) => <ActivityItem a={a} />) : <EmptyState icon="clock" title="No activity yet" />}
                </div>
              </div>
            </div>
          </div>
        )}
      </main>
    </Layout>,
  );
}

async function newRepoPage(c: C) {
  const user = await requireUser(c);
  return c.html(
    <Layout title="New repository" user={user}>
      <main class="wrap-narrow">
        <Flash msg={flashFrom(c)} />
        <h1>Create a new repository</h1>
        <p class="muted">
          Tip: you can also just <code>git push</code> to <code>{c.env.PUBLIC_URL}/git/{user.username}/&lt;name&gt;.git</code> — the repository is created on first push (private).
        </p>
        <form method="post" action="/new" class="box">
          <div class="box-body">
            <div class="row gap16">
              <div class="field">
                <label>Owner</label>
                <input type="text" value={user.username} disabled />
              </div>
              <div class="field grow">
                <label>Repository name</label>
                <input type="text" name="name" required autofocus pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" placeholder="my-project" />
              </div>
            </div>
            <div class="field">
              <label>Description (optional)</label>
              <input type="text" name="description" />
            </div>
            <label class="radio-card">
              <input type="radio" name="visibility" value="private" checked />
              <span>
                <Icon name="lock" /> <strong>Private</strong>
                <br />
                <span class="small muted">Only you and collaborators.</span>
              </span>
            </label>
            <label class="radio-card">
              <input type="radio" name="visibility" value="public" />
              <span>
                <Icon name="globe" /> <strong>Public</strong>
                <br />
                <span class="small muted">Anonymous clone and read-only web view; you can still keep some branches private.</span>
              </span>
            </label>
            <div class="field mt16">
              <label>Private branch patterns (for public repos, optional)</label>
              <input type="text" name="private_branches" placeholder="private/*, wip-*" />
            </div>
            <div class="row gap16">
              <div class="field">
                <label>Default branch</label>
                <input type="text" name="default_branch" value="main" />
              </div>
              <label class="check" style="margin-top:22px">
                <input type="checkbox" name="readme" value="1" checked /> Initialize with a README
              </label>
            </div>
            <button class="btn green" type="submit">
              Create repository
            </button>
          </div>
        </form>
      </main>
    </Layout>,
  );
}

async function importPage(c: C) {
  const user = await requireUser(c);
  return c.html(
    <Layout title="Import repository" user={user}>
      <main class="wrap-narrow">
        <Flash msg={flashFrom(c)} />
        <h1>Import a repository</h1>
        <p class="muted">Imports all branches and tags over git smart HTTP. For GitHub repositories, issues (with comments), labels and milestones can be imported too.</p>
        <form method="post" action="/import" class="box">
          <div class="box-body">
            <div class="field">
              <label>Source URL</label>
              <input type="url" name="url" required placeholder="https://github.com/owner/repo" />
            </div>
            <div class="field">
              <label>Access token (for private sources, optional)</label>
              <input type="password" name="token" autocomplete="off" placeholder="GitHub token with read access — used once, stored encrypted only for this job" />
            </div>
            <div class="row gap16">
              <div class="field grow">
                <label>New repository name</label>
                <input type="text" name="name" placeholder="defaults to the source name" />
              </div>
              <div class="field">
                <label>Visibility</label>
                <select name="visibility">
                  <option value="private">Private</option>
                  <option value="public">Public</option>
                </select>
              </div>
            </div>
            <label class="check">
              <input type="checkbox" name="issues" value="1" checked /> Import GitHub issues, labels and milestones
            </label>
            <label class="check">
              <input type="checkbox" name="mirror" value="1" /> Keep pushing changes back to this GitHub repository (push mirror, needs a token with write access)
            </label>
            <button class="btn green mt16" type="submit">
              Begin import
            </button>
          </div>
        </form>
      </main>
    </Layout>,
  );
}

async function exploreLike(c: C, publicMode: boolean) {
  const p = await principal(c);
  const user = publicMode ? null : p.user;
  const q = c.req.query("q");
  const repos = await listReposForUser(c.env, user, { q, publicOnly: publicMode });
  return c.html(
    <Layout title="Explore" user={user} nav="explore" publicMode={publicMode}>
      <main class="wrap-page" style="max-width:960px">
        <div class="row mb16">
          <h1 style="margin:0">{publicMode ? "Public repositories" : "Explore repositories"}</h1>
          <form class="right" method="get">
            <input type="search" name="q" value={q ?? ""} placeholder="Search…" />
          </form>
        </div>
        <div class="box list">{repos.length ? repos.map((r) => <RepoItem r={r} publicMode={publicMode} />) : <EmptyState icon="book" title="No repositories found" />}</div>
      </main>
    </Layout>,
  );
}

async function profile(c: C, publicMode: boolean) {
  const p = await principal(c);
  const user = publicMode ? null : p.user;
  const owner = await getUserByName(c.env, c.req.param("owner")!);
  if (!owner) throw new HttpError(404, "User not found");
  const repos = await listReposForUser(c.env, user, { ownerId: owner.id, publicOnly: publicMode });
  return c.html(
    <Layout title={owner.username} user={user} publicMode={publicMode}>
      <main class="wrap-page">
        <div class="dash">
          <aside>
            <Avatar name={owner.username} size="lg" />
            <h2 class="mt16">{owner.display_name || owner.username}</h2>
            <p class="muted">@{owner.username}</p>
            <p class="small muted">
              Joined <Time ts={owner.created_at} />
            </p>
          </aside>
          <div>
            <h3>Repositories</h3>
            <div class="box list">{repos.length ? repos.map((r) => <RepoItem r={r} publicMode={publicMode} />) : <EmptyState icon="book" title="No repositories" />}</div>
          </div>
        </div>
      </main>
    </Layout>,
  );
}

async function globalIssues(c: C) {
  const user = await requireUser(c);
  const repos = await listReposForUser(c.env, user, {});
  const q = c.req.query();
  const state = (q.state as "open" | "closed") ?? "open";
  const assignee = q.assignee === "me" ? user.username : q.assignee;
  const author = q.author === "me" ? user.username : q.author;
  const page = Math.max(1, parseInt(q.page ?? "1", 10) || 1);
  const { issues, total } = await S.listIssues(c.env, repos.map((r) => r.id), { state, assignee, author, q: q.q, sort: (q.sort as "created") ?? "updated", limit: 30, offset: (page - 1) * 30 });
  const link = (o: Record<string, string | undefined>) => "/issues?" + new URLSearchParams(Object.entries({ state, assignee: q.assignee, author: q.author, q: q.q, ...o }).filter(([, v]) => v) as [string, string][]).toString();
  return c.html(
    <Layout title="Issues" user={user} nav="issues">
      <main class="wrap-page">
        <div class="filters">
          <div class="btn-group">
            <a class={`btn ${!q.assignee && !q.author ? "primary" : ""}`} href={link({ assignee: undefined, author: undefined })}>
              All
            </a>
            <a class={`btn ${q.assignee === "me" ? "primary" : ""}`} href={link({ assignee: "me", author: undefined })}>
              Assigned to me
            </a>
            <a class={`btn ${q.author === "me" ? "primary" : ""}`} href={link({ author: "me", assignee: undefined })}>
              Created by me
            </a>
          </div>
          <form method="get" class="grow row">
            <input type="search" name="q" value={q.q ?? ""} placeholder="Search all issues" class="grow" />
            <input type="hidden" name="state" value={state} />
            {q.assignee ? <input type="hidden" name="assignee" value={q.assignee} /> : null}
            {q.author ? <input type="hidden" name="author" value={q.author} /> : null}
          </form>
        </div>
        <div class="box">
          <div class="box-head state-tabs row gap16">
            <a href={link({ state: "open" })} class={state === "open" ? "on" : ""}>
              Open
            </a>
            <a href={link({ state: "closed" })} class={state === "closed" ? "on" : ""}>
              Closed
            </a>
            <span class="right small muted">{total} issues</span>
          </div>
          <div class="list">{issues.length ? issues.map((i) => <IssueRow i={i} base="" showRepo />) : <EmptyState icon="issue" title="No issues" />}</div>
        </div>
        <div class="pagination">
          {page > 1 ? (
            <a class="btn" href={link({ page: String(page - 1) })}>
              Previous
            </a>
          ) : null}
          {page * 30 < total ? (
            <a class="btn" href={link({ page: String(page + 1) })}>
              Next
            </a>
          ) : null}
        </div>
      </main>
    </Layout>,
  );
}

async function globalMrs(c: C) {
  const user = await requireUser(c);
  const repos = await listReposForUser(c.env, user, {});
  const ids = repos.map((r) => r.id);
  const state = c.req.query("state") ?? "open";
  const mrs = ids.length
    ? (
        await c.env.DB.prepare(`SELECT mr.*, ro.username AS repo_owner, r.name AS repo_name, au.username AS author_name FROM merge_requests mr JOIN repos r ON r.id = mr.repo_id JOIN users ro ON ro.id = r.owner_id LEFT JOIN users au ON au.id = mr.author_id WHERE mr.state = ? AND mr.repo_id IN ${S.IN_JSON} ORDER BY mr.updated_at DESC LIMIT 100`)
          .bind(state, JSON.stringify(ids))
          .all<MergeRequest & { repo_owner: string; repo_name: string }>()
      ).results
    : [];
  // in public repositories the user cannot read, merge requests from or into private branches stay hidden
  const readable = await readableRepoIds(c.env, await principal(c), repos);
  const hiddenOf = new Map(repos.map((r) => [r.id, readable.has(r.id) ? [] : parseJsonArray(r.private_branches)]));
  const visibleMrs = mrs.filter((m) => !S.mrHidden(m, hiddenOf.get(m.repo_id) ?? []));
  return c.html(
    <Layout title="Merge requests" user={user} nav="mrs">
      <main class="wrap-page">
        <div class="box">
          <div class="box-head state-tabs row gap16">
            {["open", "merged", "closed"].map((s) => (
              <a href={`?state=${s}`} class={state === s ? "on" : ""}>
                {s[0].toUpperCase() + s.slice(1)}
              </a>
            ))}
          </div>
          <div class="list">{visibleMrs.length ? visibleMrs.map((m) => <MrRow m={m} base="" repoLabel />) : <EmptyState icon="mr" title="No merge requests" />}</div>
        </div>
      </main>
    </Layout>,
  );
}

async function globalRoadmap(c: C) {
  const user = await requireUser(c);
  const repos = await listReposForUser(c.env, user, {});
  const q = c.req.query();
  const w = roadmapWindow(q);
  const compact = q.compact === "1";
  const d = await S.roadmapData(c.env, repos.map((r) => r.id));
  return c.html(
    <Layout title="Roadmap" user={user} nav="roadmap">
      <main class="wrap-page" style="max-width:1600px">
        <div class="row mb16">
          <h1 style="margin:0">Roadmap</h1>
          <span class="muted">across all your repositories</span>
        </div>
        <RoadmapControls base="/roadmap" w={w} compact={compact} />
        <Roadmap milestones={d.milestones} issues={d.issues} from={w.from} months={w.months} showRepo compact={compact} />
      </main>
    </Layout>,
  );
}

export function registerHomeRoutes(app: Hono<AppEnv>) {
  app.get("/", (c) => dashboard(c));
  app.get("/new", (c) => newRepoPage(c));
  app.post("/new", async (c) => {
    const user = await requireUser(c);
    const f = await c.req.formData();
    try {
      const repo = await S.createRepo(c.env, user, {
        name: String(f.get("name") ?? ""),
        description: String(f.get("description") ?? ""),
        visibility: f.get("visibility") === "public" ? "public" : "private",
        defaultBranch: String(f.get("default_branch") || "main"),
        readme: f.get("readme") === "1",
        privateBranches: String(f.get("private_branches") ?? "")
          .split(/[,\s]+/)
          .filter(Boolean),
      });
      return redirect(c, `/${repo.owner}/${repo.name}`);
    } catch (e) {
      return redirect(c, "/new", { err: (e as Error).message });
    }
  });
  app.get("/import", (c) => importPage(c));
  app.post("/import", async (c) => {
    const user = await requireUser(c);
    const f = await c.req.formData();
    const url = String(f.get("url") ?? "").trim();
    if (!S.validRemoteUrl(url)) return redirect(c, "/import", { err: "Please enter an https URL" });
    const name = String(f.get("name") || "").trim() || url.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
    try {
      const repo = await S.createRepo(c.env, user, { name, visibility: f.get("visibility") === "public" ? "public" : "private" });
      const token = String(f.get("token") ?? "");
      const enc = token ? await encrypt(c.env.ENCRYPTION_KEY, token) : null;
      await c.env.DB.prepare("UPDATE repos SET import_status = 'queued' WHERE id = ?").bind(repo.id).run();
      if (f.get("mirror") && token) await c.env.DB.prepare("UPDATE repos SET mirror_url = ?, mirror_auth = ? WHERE id = ?").bind(url.replace(/(\.git)?\/*$/, ".git"), enc, repo.id).run();
      S.emit(c.env, waitUntil(c), { kind: "import", repoId: repo.id, actorId: user.id, url, auth: enc, issues: f.get("issues") === "1" });
      return redirect(c, `/${repo.owner}/${repo.name}`, { ok: "Import started — refresh in a moment." });
    } catch (e) {
      return redirect(c, "/import", { err: (e as Error).message });
    }
  });
  app.get("/explore", (c) => exploreLike(c, false));
  app.get("/issues", (c) => globalIssues(c));
  app.get("/merge_requests", (c) => globalMrs(c));
  app.get("/roadmap", (c) => globalRoadmap(c));
  app.get("/:owner", (c) => profile(c, false));
}
