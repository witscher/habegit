import type { Env, EventMessage, GitCtx, RefUpdate } from "../env";
import { getRepoById, getUserById, now, logActivity, type Repo, type User, type Webhook, parseJsonArray } from "./db";
import { repoStub, closeIssuesFrom, getIssue, getMR, createMR, emit, HttpError } from "./services";
import { decrypt, hmacHex } from "./crypto";
import { ZERO_OID } from "../git/util";

const noop = (p: Promise<unknown>) => {
  p.catch((e) => console.error(e));
};

export async function processEvent(env: Env, msg: EventMessage): Promise<void> {
  const repo = await getRepoById(env, msg.repoId);
  if (!repo) return;
  const actor = "actorId" in msg && msg.actorId ? await getUserById(env, msg.actorId) : null;
  switch (msg.kind) {
    case "push":
      return onPush(env, repo, actor, msg.updates);
    case "issue": {
      const issue = await getIssue(env, repo.id, msg.issueNumber);
      return deliver(env, repo, actor, "issues", { action: msg.action, issue });
    }
    case "issue_comment": {
      const issue = await getIssue(env, repo.id, msg.issueNumber);
      const comment = await env.DB.prepare("SELECT * FROM comments WHERE id = ?").bind(msg.commentId).first();
      return deliver(env, repo, actor, "issue_comment", { action: "created", issue, comment });
    }
    case "merge_request": {
      const mr = await getMR(env, repo.id, msg.number);
      return deliver(env, repo, actor, "merge_request", { action: msg.action, merge_request: mr });
    }
    case "mirror":
      return runMirror(env, repo);
    case "import":
      return runImport(env, repo, actor, msg.url, msg.auth, msg.issues);
  }
}

async function onPush(env: Env, repo: Repo, actor: User | null, updates: RefUpdate[]) {
  await env.DB.prepare("UPDATE repos SET pushed_at = ?, updated_at = ? WHERE id = ?").bind(now(), now(), repo.id).run();
  const stub = repoStub(env, repo);
  const refs = await stub.rpcRefs([]);
  if (refs.headExists && refs.head !== repo.default_branch) {
    await env.DB.prepare("UPDATE repos SET default_branch = ? WHERE id = ?").bind(refs.head, repo.id).run();
    repo.default_branch = refs.head;
  }
  for (const u of updates) {
    if (!u.ref.startsWith("refs/heads/")) {
      if (u.ref.startsWith("refs/tags/")) await logActivity(env, repo.id, actor?.id ?? null, u.new === ZERO_OID ? "tag.delete" : "tag.push", { tag: u.ref.slice(10) });
      continue;
    }
    const branch = u.ref.slice(11);
    const deleted = u.new === ZERO_OID;
    const created = u.old === ZERO_OID;
    const base = u.old && !created ? u.old : branch !== repo.default_branch ? repo.default_branch : null;
    const commits = deleted ? [] : await stub.rpcCommitsBetween(base, u.new, 500);
    const quiet = u.viaMerge || u.old === ""; // merges in habeGit log their own activity
    if (!quiet) {
      await logActivity(env, repo.id, actor?.id ?? null, deleted ? "branch.delete" : created ? "branch.create" : "push", {
        branch,
        before: u.old,
        after: u.new,
        commits: commits.slice(0, 5).map((c) => ({ oid: c.oid, summary: c.summary })),
        count: commits.length,
      });
    }
    if (!deleted && branch === repo.default_branch) {
      for (const c of commits) await closeIssuesFrom(env, repo, actor, c.message, { commit: c.oid }, noop);
    }
    // merge requests with this source branch
    const srcMRs = (await env.DB.prepare("SELECT * FROM merge_requests WHERE repo_id = ? AND source_branch = ? AND state = 'open'").bind(repo.id, branch).all<{ id: number; number: number; head_oid: string }>()).results;
    for (const mr of srcMRs) {
      if (deleted) {
        await addMrEvent(env, repo, mr.id, actor, { type: "source_deleted" });
        continue;
      }
      if (mr.head_oid === u.new) continue;
      if (!commits.length && created) continue;
      await env.DB.prepare("UPDATE merge_requests SET head_oid = ?, updated_at = ? WHERE id = ?").bind(u.new, now(), mr.id).run();
      await addMrEvent(env, repo, mr.id, actor, { type: "pushed", count: commits.length, after: u.new, commits: commits.slice(0, 10).map((c) => ({ oid: c.oid, summary: c.summary })) });
    }
    // merge requests targeting this branch: detect merges done outside habegit
    if (!deleted) {
      const tgtMRs = (await env.DB.prepare("SELECT * FROM merge_requests WHERE repo_id = ? AND target_branch = ? AND state = 'open'").bind(repo.id, branch).all<{ id: number; number: number; source_branch: string; title: string; body: string }>()).results;
      for (const mr of tgtMRs) {
        if (mr.source_branch === branch) continue;
        const src = await stub.rpcResolve("refs/heads/" + mr.source_branch, []);
        if (!src) continue;
        // only a push that brings the source in counts; a source already contained before (empty MR) does not
        if (u.old && u.old !== ZERO_OID && (src === u.old || (await stub.rpcIsAncestor(src, u.old)))) continue;
        if (await stub.rpcIsAncestor(src, u.new)) {
          await env.DB.prepare("UPDATE merge_requests SET state = 'merged', merged_by = ?, merge_commit = ?, merged_at = ?, head_oid = ?, updated_at = ? WHERE id = ?")
            .bind(actor?.id ?? null, u.new, now(), src, now(), mr.id)
            .run();
          await addMrEvent(env, repo, mr.id, actor, { type: "merged", commit: u.new, method: "push", base: u.old && u.old !== ZERO_OID ? u.old : undefined });
          await closeIssuesFrom(env, repo, actor, `${mr.title}\n${mr.body}`, { mr: mr.number }, noop);
        }
      }
    }
    // a merge in habeGit moves the branch like any push: hooks listening for "push" (deploys) need to hear about it
    if (!quiet || (u.viaMerge && u.old)) await deliver(env, repo, actor, "push", { ref: u.ref, before: u.old, after: u.new, deleted, created: u.old === ZERO_OID, commits: commits.slice(0, 50) });
  }
  if (repo.mirror_url) await runMirror(env, repo);
}

async function addMrEvent(env: Env, repo: Repo, mrId: number, actor: User | null, data: Record<string, unknown>) {
  const t = now();
  await env.DB.prepare("INSERT INTO comments (repo_id, target_type, target_id, author_id, kind, body, data, created_at, updated_at) VALUES (?, 'mr', ?, ?, 'event', '', ?, ?, ?)")
    .bind(repo.id, mrId, actor?.id ?? null, JSON.stringify(data), t, t)
    .run();
}

async function runMirror(env: Env, repo: Repo) {
  if (!repo.mirror_url) return;
  try {
    const auth = await decrypt(env.ENCRYPTION_KEY, repo.mirror_auth);
    const hidden = repo.mirror_private ? [] : parseJsonArray(repo.private_branches);
    const r = await repoStub(env, repo).rpcPushMirror(repo.mirror_url, auth ? basicAuth(auth) : null, hidden);
    await env.DB.prepare("UPDATE repos SET mirror_status = ?, mirror_at = ? WHERE id = ?").bind(`ok: ${r.updated.length} ref(s) updated${r.message ? " — " + r.message.slice(0, 500) : ""}`, now(), repo.id).run();
  } catch (e) {
    await env.DB.prepare("UPDATE repos SET mirror_status = ?, mirror_at = ? WHERE id = ?").bind(`error: ${(e as Error).message}`.slice(0, 1000), now(), repo.id).run();
  }
}

export function basicAuth(token: string) {
  if (token.includes(":")) return "Basic " + btoa(token);
  return "Basic " + btoa("x-access-token:" + token);
}

// ------------------------------------------------------------------ import
async function gh<T>(url: string, token: string | null): Promise<{ data: T; next: string | null }> {
  const r = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "habegit-importer", ...(token ? { authorization: "Bearer " + token } : {}) } });
  if (!r.ok) throw new Error(`GitHub API ${r.status} for ${url}`);
  const link = r.headers.get("link") ?? "";
  const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
  return { data: (await r.json()) as T, next };
}

async function ghAll<T>(url: string, token: string | null, max = 5000): Promise<T[]> {
  const out: T[] = [];
  let next: string | null = url;
  while (next && out.length < max) {
    const r: { data: T[]; next: string | null } = await gh<T[]>(next, token);
    out.push(...r.data);
    next = r.next;
  }
  return out;
}

async function runImport(env: Env, repo: Repo, actor: User | null, url: string, authEnc: string | null, issues: boolean) {
  await env.DB.prepare("UPDATE repos SET import_status = 'running', import_error = NULL WHERE id = ?").bind(repo.id).run();
  try {
    const token = await decrypt(env.ENCRYPTION_KEY, authEnc);
    const res = await repoStub(env, repo).rpcImport(url, token ? basicAuth(token) : null);
    if (res.head) await env.DB.prepare("UPDATE repos SET default_branch = ? WHERE id = ?").bind(res.head.replace(/^refs\/heads\//, ""), repo.id).run();
    let issueNote = "";
    const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/*$/.exec(url);
    if (issues && m) {
      try {
        issueNote = await importGithubIssues(env, repo, actor, m[1], m[2], token && !token.includes(":") ? token : token?.split(":")[1] ?? null);
      } catch (e) {
        issueNote = ` — issue import stopped: ${(e as Error).message}${token ? "" : " (unauthenticated GitHub API requests are limited to 60/hour; provide a token)"}`;
      }
    }
    await env.DB.prepare("UPDATE repos SET import_status = ?, pushed_at = ? WHERE id = ?").bind(`done: ${res.refs} refs, ${res.objects} objects${issueNote}`, now(), repo.id).run();
    await logActivity(env, repo.id, actor?.id ?? null, "repo.import", { url, refs: res.refs, objects: res.objects });
  } catch (e) {
    console.error("import failed", e);
    await env.DB.prepare("UPDATE repos SET import_status = 'failed', import_error = ? WHERE id = ?").bind(String((e as Error).message).slice(0, 2000), repo.id).run();
  }
}

interface GhLabel {
  name: string;
  color: string;
  description: string | null;
}
interface GhMilestone {
  number: number;
  title: string;
  description: string | null;
  state: string;
  due_on: string | null;
  created_at: string;
}
interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  state_reason: string | null;
  user: { login: string } | null;
  labels: { name: string }[];
  milestone: { number: number } | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  pull_request?: unknown;
  html_url: string;
}
interface GhComment {
  issue_url: string;
  body: string;
  user: { login: string } | null;
  created_at: string;
}

async function importGithubIssues(env: Env, repo: Repo, actor: User | null, owner: string, name: string, token: string | null): Promise<string> {
  const base = `https://api.github.com/repos/${owner}/${name}`;
  const labels = await ghAll<GhLabel>(`${base}/labels?per_page=100`, token);
  for (const l of labels) {
    await env.DB.prepare("INSERT INTO labels (repo_id, name, color, description) VALUES (?, ?, ?, ?) ON CONFLICT(repo_id, name) DO UPDATE SET color = excluded.color")
      .bind(repo.id, l.name, "#" + l.color, l.description ?? "")
      .run();
  }
  const labelIds = new Map((await env.DB.prepare("SELECT id, name FROM labels WHERE repo_id = ?").bind(repo.id).all<{ id: number; name: string }>()).results.map((r) => [r.name, r.id]));
  const milestones = await ghAll<GhMilestone>(`${base}/milestones?state=all&per_page=100`, token);
  const msIds = new Map<number, number>();
  for (const ms of milestones) {
    const r = await env.DB.prepare("INSERT INTO milestones (repo_id, title, description, state, due_date, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(repo.id, ms.title, ms.description ?? "", ms.state === "closed" ? "closed" : "open", ms.due_on ? ms.due_on.slice(0, 10) : null, Math.floor(Date.parse(ms.created_at) / 1000))
      .first<{ id: number }>();
    msIds.set(ms.number, r!.id);
  }
  const all = (await ghAll<GhIssue>(`${base}/issues?state=all&per_page=100&sort=created&direction=asc`, token)).filter((i) => !i.pull_request);
  const comments = await ghAll<GhComment>(`${base}/issues/comments?per_page=100`, token, 20000);
  const byIssue = new Map<number, GhComment[]>();
  for (const c of comments) {
    const n = parseInt(c.issue_url.split("/").pop()!, 10);
    if (!byIssue.has(n)) byIssue.set(n, []);
    byIssue.get(n)!.push(c);
  }
  let count = 0;
  for (const i of all) {
    const exists = await env.DB.prepare("SELECT 1 FROM issues WHERE repo_id = ? AND number = ?").bind(repo.id, i.number).first();
    if (exists) continue;
    const ts = (s: string | null) => (s ? Math.floor(Date.parse(s) / 1000) : null);
    const body = `${i.body ?? ""}\n\n---\n_Imported from GitHub [#${i.number}](${i.html_url}), originally opened by @${i.user?.login ?? "ghost"}._`;
    const row = await env.DB.prepare(
      "INSERT INTO issues (repo_id, number, title, body, state, state_reason, status, author_id, milestone_id, created_at, updated_at, closed_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
      .bind(repo.id, i.number, i.title, body, i.state === "closed" ? "closed" : "open", i.state_reason, i.state === "closed" ? "done" : "todo", actor?.id ?? null, i.milestone ? msIds.get(i.milestone.number) ?? null : null, ts(i.created_at), ts(i.updated_at), ts(i.closed_at), ts(i.created_at))
      .first<{ id: number }>();
    const stmts = i.labels.filter((l) => labelIds.has(l.name)).map((l) => env.DB.prepare("INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)").bind(row!.id, labelIds.get(l.name)!));
    for (const c of byIssue.get(i.number) ?? []) {
      stmts.push(
        env.DB.prepare("INSERT INTO comments (repo_id, target_type, target_id, author_id, kind, body, created_at, updated_at) VALUES (?, 'issue', ?, ?, 'comment', ?, ?, ?)").bind(
          repo.id,
          row!.id,
          actor?.id ?? null,
          `${c.body}\n\n_— @${c.user?.login ?? "ghost"} on GitHub_`,
          ts(c.created_at),
          ts(c.created_at),
        ),
      );
    }
    for (let k = 0; k < stmts.length; k += 50) await env.DB.batch(stmts.slice(k, k + 50));
    count++;
  }
  return `, ${count} issues, ${milestones.length} milestones, ${labels.length} labels`;
}

// ------------------------------------------------------------------ webhooks
export async function deliver(env: Env, repo: Repo, actor: User | null, event: string, payload: Record<string, unknown>) {
  const hooks = (await env.DB.prepare("SELECT * FROM webhooks WHERE repo_id = ? AND active = 1").bind(repo.id).all<Webhook>()).results;
  const targets = hooks.filter((h) => {
    const ev = parseJsonArray(h.events);
    return ev.includes("*") || ev.includes(event);
  });
  if (!targets.length) return;
  const body = JSON.stringify({
    event,
    ...payload,
    repository: { id: repo.id, name: repo.name, owner: repo.owner, full_name: `${repo.owner}/${repo.name}`, visibility: repo.visibility, default_branch: repo.default_branch, html_url: `${env.PUBLIC_URL}/${repo.owner}/${repo.name}`, clone_url: `${env.PUBLIC_URL}/git/${repo.owner}/${repo.name}.git` },
    sender: actor ? { username: actor.username } : null,
  });
  for (const h of targets) await deliverOne(env, h, event, body);
}

export async function deliverOne(env: Env, h: Webhook, event: string, body: string) {
  const id = crypto.randomUUID();
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "habegit-hookshot/1.0", "x-habegit-event": event, "x-habegit-delivery": id };
  const secret = await decrypt(env.ENCRYPTION_KEY, h.secret);
  if (secret) headers["x-habegit-signature-256"] = "sha256=" + (await hmacHex(secret, body));
  const start = Date.now();
  let status: number | null = null;
  let error: string | null = null;
  let response = "";
  try {
    const r = await fetch(h.url, { method: "POST", headers, body, signal: AbortSignal.timeout(10000) });
    status = r.status;
    response = (await r.text()).slice(0, 2000);
  } catch (e) {
    error = String((e as Error).message ?? e);
  }
  await env.DB.prepare("INSERT INTO webhook_deliveries (webhook_id, event, status, error, duration_ms, request, response, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(h.id, event, status, error, Date.now() - start, body.slice(0, 20000), response, now())
    .run();
  await env.DB.prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ? AND id NOT IN (SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT 50)").bind(h.id, h.id).run();
}

// ------------------------------------------------------------------ called from the repository DO after a push
export async function afterPush(env: Env, waitUntil: (p: Promise<unknown>) => void, ctx: GitCtx, updates: RefUpdate[], pushOptions: string[]): Promise<string | null> {
  emit(env, waitUntil, { kind: "push", repoId: ctx.repoId, actorId: ctx.actorId, updates });
  const repo = await getRepoById(env, ctx.repoId);
  if (!repo) return null;
  const opts = new Map<string, string>();
  for (const o of pushOptions) {
    const i = o.indexOf("=");
    opts.set(i < 0 ? o : o.slice(0, i), i < 0 ? "" : o.slice(i + 1));
  }
  const lines: string[] = [];
  const actor = ctx.actorId ? await getUserById(env, ctx.actorId) : null;
  for (const u of updates) {
    if (!u.ref.startsWith("refs/heads/") || u.new === ZERO_OID) continue;
    const branch = u.ref.slice(11);
    if (branch === repo.default_branch) continue;
    const existing = await env.DB.prepare("SELECT number FROM merge_requests WHERE repo_id = ? AND source_branch = ? AND state = 'open'").bind(repo.id, branch).first<{ number: number }>();
    const base = `${env.PUBLIC_URL}/${repo.owner}/${repo.name}`;
    if (existing) {
      lines.push(`View merge request !${existing.number} for '${branch}':`, `  ${base}/merge_requests/${existing.number}`);
    } else if (opts.has("mr.create") || opts.has("merge_request.create")) {
      try {
        const mr = await createMR(
          env,
          repo,
          actor,
          {
            source: branch,
            target: opts.get("mr.target") ?? opts.get("merge_request.target") ?? repo.default_branch,
            title: opts.get("mr.title") ?? opts.get("merge_request.title") ?? (await firstCommitTitle(env, repo, u)) ?? branch,
            body: (opts.get("mr.description") ?? opts.get("merge_request.description") ?? "").replace(/\\n/g, "\n"),
            draft: opts.has("mr.draft") || opts.has("merge_request.draft"),
          },
          [],
          waitUntil,
        );
        lines.push(`Created merge request !${mr.number}:`, `  ${base}/merge_requests/${mr.number}`);
      } catch (e) {
        lines.push(`Could not create merge request: ${e instanceof HttpError ? e.message : String(e)}`);
      }
    } else {
      lines.push(`To create a merge request for '${branch}', visit:`, `  ${base}/merge_requests/new?source=${encodeURIComponent(branch)}`);
    }
  }
  if (!lines.length) return null;
  return "\n" + lines.map((l) => "habegit: " + l).join("\n") + "\n\n";
}

async function firstCommitTitle(env: Env, repo: Repo, u: RefUpdate): Promise<string | null> {
  const commits = await repoStub(env, repo).rpcCommitsBetween(repo.default_branch, u.new, 50);
  if (commits.length === 1) return commits[0].summary;
  return null;
}
