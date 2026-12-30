import type { Env, GitCtx, EventMessage } from "../env";
import {
  type Repo,
  type User,
  type Issue,
  type Label,
  type Milestone,
  type MergeRequest,
  type Comment,
  now,
  getRepo,
  getBranchRules,
  logActivity,
  parseJsonArray,
} from "./db";
import { type Principal, type Level, atLeast, hiddenPatterns, RESERVED } from "./auth";
import { uuid } from "./crypto";
import type { Person } from "../git/objects";
import { matchesAny, validBranchName } from "../git/util";
import { deleteLfs } from "./lfs";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function repoStub(env: Env, repo: { id: string }) {
  return env.REPO.get(env.REPO.idFromName(repo.id));
}

export function personFor(user: User | null, fallback = "habegit"): Person {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const tz = (off >= 0 ? "+" : "-") + String(Math.floor(Math.abs(off) / 60)).padStart(2, "0") + String(Math.abs(off) % 60).padStart(2, "0");
  return { name: user?.display_name || user?.username || fallback, email: user?.email || `${user?.username ?? fallback}@users.habegit`, time: Math.floor(Date.now() / 1000), tz };
}

/**
 * Same rules as a git push for writes that do not go through git (web editor, REST/MCP commit_files,
 * branch creation): a valid branch name, and no direct commits to a branch whose protection requires a
 * merge request unless the caller is a repository admin.
 */
export async function assertDirectCommit(env: Env, repo: Repo, level: Level, branch: string) {
  // a branch that was pushed with git may have a name this rule does not allow for new ones
  if (!validBranchName(branch) && !(await repoStub(env, repo).rpcRefs([])).branches.some((b) => b.name === branch)) throw new HttpError(400, "Invalid branch name");
  const rule = (await getBranchRules(env, repo.id)).find((r) => matchesAny("refs/heads/" + branch, [r.pattern]));
  if (rule?.require_mr && !atLeast(level, "admin")) throw new HttpError(403, `protected branch '${branch}': changes must go through a merge request`);
}

export async function buildGitCtx(env: Env, p: Principal, repo: Repo, level: Level): Promise<GitCtx> {
  const rules = await getBranchRules(env, repo.id);
  return {
    repoId: repo.id,
    canRead: atLeast(level, "read"),
    canWrite: atLeast(level, "write") && !repo.archived,
    isAdmin: atLeast(level, "admin"),
    hidden: hiddenPatterns(repo, level),
    protected: rules.map((r) => ({ pattern: r.pattern, allowForcePush: !!r.allow_force_push, allowDelete: !!r.allow_delete, requireMergeRequest: !!r.require_mr })),
    actorId: p.user?.id ?? null,
    actorName: p.user?.username ?? "anonymous",
  };
}

// ------------------------------------------------------------------ events
export function emit(env: Env, waitUntil: (p: Promise<unknown>) => void, msg: EventMessage) {
  if (env.EVENTS) waitUntil(env.EVENTS.send(msg).catch((e) => console.error("queue send failed", e)));
  else
    waitUntil(
      import("./events").then((m) => m.processEvent(env, msg)).catch((e) => console.error("event failed", e)),
    );
}

// ------------------------------------------------------------------ repos
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** An https URL with a host, for imports and mirrors. */
export const validRemoteUrl = (url: string) => /^https:\/\//.test(url) && URL.canParse(url);

export function validRepoName(name: string) {
  return NAME_RE.test(name) && !name.endsWith(".git") && !RESERVED.has(name.toLowerCase());
}

export async function createRepo(
  env: Env,
  owner: User,
  opts: { name: string; description?: string; visibility?: "public" | "private"; defaultBranch?: string; readme?: boolean; privateBranches?: string[] },
): Promise<Repo> {
  const name = (opts.name ?? "").trim();
  if (!validRepoName(name)) throw new HttpError(400, "Invalid repository name (letters, digits, . _ - ; must not end with .git)");
  if (await getRepo(env, owner.username, name)) throw new HttpError(409, "A repository with this name already exists");
  const id = uuid();
  const branch = (opts.defaultBranch || "main").trim();
  if (!validBranchName(branch)) throw new HttpError(400, "Invalid branch name");
  const t = now();
  await env.DB.prepare(
    "INSERT INTO repos (id, owner_id, name, description, visibility, default_branch, private_branches, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, owner.id, name, opts.description ?? "", opts.visibility ?? "private", branch, JSON.stringify(opts.privateBranches ?? []), t, t)
    .run();
  const defaults: [string, string, string][] = [
    ["bug", "#d73a4a", "Something isn't working"],
    ["enhancement", "#a2eeef", "New feature or request"],
    ["documentation", "#0075ca", "Improvements or additions to documentation"],
    ["question", "#d876e3", "Further information is requested"],
  ];
  await env.DB.batch(defaults.map(([n, c, d]) => env.DB.prepare("INSERT INTO labels (repo_id, name, color, description) VALUES (?, ?, ?, ?)").bind(id, n, c, d)));
  const stub = repoStub(env, { id });
  await stub.rpcInit(branch);
  if (opts.readme) {
    await stub.rpcCommitFiles({
      branch,
      expectedOid: null,
      changes: [{ path: "README.md", content: `# ${name}\n\n${opts.description ?? ""}\n` }],
      message: "Initial commit",
      author: personFor(owner),
    });
    await env.DB.prepare("UPDATE repos SET pushed_at = ? WHERE id = ?").bind(now(), id).run();
  }
  await logActivity(env, id, owner.id, "repo.create", { name });
  return (await getRepo(env, owner.username, name))!;
}

export async function deleteRepo(env: Env, repo: Repo) {
  await repoStub(env, repo).rpcDestroy();
  await deleteLfs(env, repo.id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM issue_labels WHERE issue_id IN (SELECT id FROM issues WHERE repo_id = ?)").bind(repo.id),
    env.DB.prepare("DELETE FROM comments WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM issues WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM merge_requests WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM milestones WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM labels WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM webhooks WHERE repo_id = ?)").bind(repo.id),
    env.DB.prepare("DELETE FROM webhooks WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM branch_rules WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM collaborators WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM activity WHERE repo_id = ?").bind(repo.id),
    env.DB.prepare("DELETE FROM repos WHERE id = ?").bind(repo.id),
  ]);
}

// ------------------------------------------------------------------ issues
export const STATUSES = [
  { key: "backlog", label: "Backlog" },
  { key: "todo", label: "To do" },
  { key: "in_progress", label: "In progress" },
  { key: "in_review", label: "In review" },
  { key: "done", label: "Done" },
] as const;
export const PRIORITIES = ["none", "low", "medium", "high", "urgent"] as const;

export interface IssueFilter {
  state?: "open" | "closed" | "all";
  label?: string;
  milestoneId?: number | "none";
  assignee?: string; // username or "none"
  author?: string;
  status?: string;
  q?: string;
  sort?: "created" | "updated" | "priority" | "due";
  limit?: number;
  offset?: number;
  scheduled?: boolean; // only issues that belong on the roadmap (dates or a milestone)
}

const ISSUE_SELECT = `SELECT i.*, au.username AS author_name, asg.username AS assignee_name, m.title AS milestone_title,
  (SELECT COUNT(*) FROM comments c WHERE c.target_type = 'issue' AND c.target_id = i.id AND c.kind = 'comment') AS comment_count,
  ro.username AS repo_owner, r.name AS repo_name
  FROM issues i
  JOIN repos r ON r.id = i.repo_id JOIN users ro ON ro.id = r.owner_id
  LEFT JOIN users au ON au.id = i.author_id
  LEFT JOIN users asg ON asg.id = i.assignee_id
  LEFT JOIN milestones m ON m.id = i.milestone_id`;

/** "IN (…)" over a JSON array: one bound value, because D1 allows at most 100 per query. */
export const IN_JSON = "(SELECT value FROM json_each(?))";

async function attachLabels(env: Env, issues: Issue[]) {
  if (!issues.length) return issues;
  const ids = issues.map((i) => i.id);
  const rows: (Label & { issue_id: number })[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const r = await env.DB.prepare(`SELECT il.issue_id, l.* FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id IN (${chunk.map(() => "?").join(",")}) ORDER BY l.name`)
      .bind(...chunk)
      .all<Label & { issue_id: number }>();
    rows.push(...r.results);
  }
  const by = new Map<number, Label[]>();
  for (const r of rows) {
    const { issue_id, ...l } = r;
    if (!by.has(issue_id)) by.set(issue_id, []);
    by.get(issue_id)!.push(l);
  }
  for (const i of issues) i.labels = by.get(i.id) ?? [];
  return issues;
}

export async function listIssues(env: Env, repoIds: string[] | null, f: IssueFilter = {}): Promise<{ issues: Issue[]; total: number }> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (repoIds) {
    if (!repoIds.length) return { issues: [], total: 0 };
    where.push(`i.repo_id IN ${IN_JSON}`);
    binds.push(JSON.stringify(repoIds));
  }
  const state = f.state ?? "open";
  if (state !== "all") {
    where.push("i.state = ?");
    binds.push(state);
  }
  if (f.label) {
    where.push("EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = i.id AND l.name = ?)");
    binds.push(f.label);
  }
  if (f.milestoneId === "none") where.push("i.milestone_id IS NULL");
  else if (f.milestoneId) {
    where.push("i.milestone_id = ?");
    binds.push(f.milestoneId);
  }
  if (f.assignee === "none") where.push("i.assignee_id IS NULL");
  else if (f.assignee) {
    where.push("asg.username = ?");
    binds.push(f.assignee);
  }
  if (f.author) {
    where.push("au.username = ?");
    binds.push(f.author);
  }
  if (f.status) {
    where.push("i.status = ?");
    binds.push(f.status);
  }
  if (f.q) {
    if (/^#?\d+$/.test(f.q.trim())) {
      where.push("i.number = ?");
      binds.push(parseInt(f.q.replace("#", ""), 10));
    } else {
      // instr, not LIKE: % and _ are ordinary characters, and D1 limits LIKE patterns to 50 bytes
      where.push("(instr(lower(i.title), lower(?)) OR instr(lower(i.body), lower(?)))");
      binds.push(f.q, f.q);
    }
  }
  if (f.scheduled) where.push("(i.start_date IS NOT NULL OR i.due_date IS NOT NULL OR i.milestone_id IS NOT NULL)");
  const order =
    f.sort === "updated"
      ? "i.updated_at DESC"
      : f.sort === "priority"
        ? "CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, i.number DESC"
        : f.sort === "due"
          ? "i.due_date IS NULL, i.due_date ASC, i.number DESC"
          : "i.created_at DESC, i.id DESC";
  const w = where.length ? "WHERE " + where.join(" AND ") : "";
  const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM issues i LEFT JOIN users au ON au.id = i.author_id LEFT JOIN users asg ON asg.id = i.assignee_id ${w}`)
    .bind(...binds)
    .first<{ n: number }>();
  const r = await env.DB.prepare(`${ISSUE_SELECT} ${w} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(...binds, f.limit ?? 50, f.offset ?? 0)
    .all<Issue>();
  return { issues: await attachLabels(env, r.results), total: total?.n ?? 0 };
}

export async function getIssue(env: Env, repoId: string, number: number): Promise<Issue | null> {
  const i = await env.DB.prepare(`${ISSUE_SELECT} WHERE i.repo_id = ? AND i.number = ?`).bind(repoId, number).first<Issue>();
  if (!i) return null;
  await attachLabels(env, [i]);
  return i;
}

async function resolveLabels(env: Env, repoId: string, names: string[]): Promise<Label[]> {
  if (!names.length) return [];
  const r = await env.DB.prepare(`SELECT * FROM labels WHERE repo_id = ? AND name IN ${IN_JSON}`)
    .bind(repoId, JSON.stringify(names))
    .all<Label>();
  return r.results;
}

async function userIdByName(env: Env, username: string | null | undefined): Promise<string | null> {
  if (!username) return null;
  const u = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username.replace(/^@/, "")).first<{ id: string }>();
  if (!u) throw new HttpError(400, `Unknown user ${username}`);
  return u.id;
}

async function addEvent(env: Env, repoId: string, type: "issue" | "mr", targetId: number, actorId: string | null, data: Record<string, unknown>) {
  const t = now();
  await env.DB.prepare("INSERT INTO comments (repo_id, target_type, target_id, author_id, kind, body, data, created_at, updated_at) VALUES (?, ?, ?, ?, 'event', '', ?, ?, ?)")
    .bind(repoId, type, targetId, actorId, JSON.stringify(data), t, t)
    .run();
}

export interface IssueInput {
  title?: string;
  body?: string;
  labels?: string[];
  assignee?: string | null;
  milestoneId?: number | null;
  status?: string;
  priority?: string;
  startDate?: string | null;
  dueDate?: string | null;
  estimate?: number | null;
  state?: "open" | "closed";
  stateReason?: string | null;
}

/** A milestone id must belong to the issue's own repository (ids are global). */
async function checkMilestone(env: Env, repoId: string, id: number | null | undefined) {
  if (id === null || id === undefined) return;
  if (!Number.isInteger(id) || !(await getMilestone(env, repoId, id))) throw new HttpError(400, `milestone ${id} does not exist in this repository`);
}

function checkRange(start: string | null, due: string | null) {
  if (start && due && start > due) throw new HttpError(400, "start date must be on or before the due date");
}

function normDate(d: string | null | undefined): string | null {
  if (!d) return null;
  const t = /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(d + "T00:00:00Z") : NaN;
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== d) throw new HttpError(400, "dates must be valid and written YYYY-MM-DD");
  return d;
}

export async function createIssue(env: Env, repo: Repo, actor: User | null, input: IssueInput, waitUntil: (p: Promise<unknown>) => void): Promise<Issue> {
  const title = (input.title ?? "").trim();
  if (!title) throw new HttpError(400, "title is required");
  const t = now();
  const status = input.status && STATUSES.some((s) => s.key === input.status) ? input.status : "todo";
  const priority = input.priority && (PRIORITIES as readonly string[]).includes(input.priority) ? input.priority : "none";
  const assigneeId = await userIdByName(env, input.assignee ?? null);
  await checkMilestone(env, repo.id, input.milestoneId);
  checkRange(normDate(input.startDate), normDate(input.dueDate));
  const res = await env.DB.prepare(
    `INSERT INTO issues (repo_id, number, title, body, status, priority, position, author_id, assignee_id, milestone_id, start_date, due_date, estimate, created_at, updated_at, state, state_reason, closed_at)
     VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM issues WHERE repo_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, number`,
  )
    .bind(repo.id, repo.id, title, input.body ?? "", status, priority, t, actor?.id ?? null, assigneeId, input.milestoneId ?? null, normDate(input.startDate), normDate(input.dueDate), input.estimate ?? null, t, t, ...(status === "done" ? ["closed", "completed", t] : ["open", null, null]))
    .first<{ id: number; number: number }>();
  const labels = await resolveLabels(env, repo.id, input.labels ?? []);
  if (labels.length) await env.DB.batch(labels.map((l) => env.DB.prepare("INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)").bind(res!.id, l.id)));
  await logActivity(env, repo.id, actor?.id ?? null, "issue.open", { number: res!.number, title });
  emit(env, waitUntil, { kind: "issue", repoId: repo.id, actorId: actor?.id ?? null, action: "opened", issueNumber: res!.number });
  return (await getIssue(env, repo.id, res!.number))!;
}

export async function updateIssue(env: Env, repo: Repo, actor: User | null, number: number, input: IssueInput, waitUntil: (p: Promise<unknown>) => void): Promise<Issue> {
  const issue = await getIssue(env, repo.id, number);
  if (!issue) throw new HttpError(404, "issue not found");
  const sets: string[] = [];
  const binds: unknown[] = [];
  const events: Record<string, unknown>[] = [];
  const set = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    binds.push(v);
  };
  if (input.title !== undefined && input.title.trim() && input.title !== issue.title) {
    set("title", input.title.trim());
    events.push({ type: "renamed", from: issue.title, to: input.title.trim() });
  }
  if (input.body !== undefined && input.body !== issue.body) set("body", input.body);
  let newState = issue.state;
  if (input.status !== undefined && input.status !== issue.status && STATUSES.some((s) => s.key === input.status)) {
    set("status", input.status);
    events.push({ type: "status", from: issue.status, to: input.status });
    if (input.status === "done" && issue.state === "open" && input.state === undefined) newState = "closed";
    if (input.status !== "done" && issue.state === "closed" && input.state === undefined) newState = "open";
  }
  if (input.state !== undefined) newState = input.state;
  if (newState !== issue.state) {
    set("state", newState);
    set("closed_at", newState === "closed" ? now() : null);
    set("state_reason", newState === "closed" ? input.stateReason ?? "completed" : null);
    if (newState === "closed" && input.status === undefined) set("status", "done");
    if (newState === "open" && input.status === undefined && issue.status === "done") set("status", "todo");
    events.push({ type: newState === "closed" ? "closed" : "reopened", reason: input.stateReason ?? undefined });
  }
  if (input.priority !== undefined && input.priority !== issue.priority && (PRIORITIES as readonly string[]).includes(input.priority)) {
    set("priority", input.priority);
    events.push({ type: "priority", to: input.priority });
  }
  if (input.assignee !== undefined) {
    const id = await userIdByName(env, input.assignee);
    if (id !== issue.assignee_id) {
      set("assignee_id", id);
      events.push({ type: "assigned", to: input.assignee || null });
    }
  }
  if (input.milestoneId !== undefined && input.milestoneId !== issue.milestone_id) {
    await checkMilestone(env, repo.id, input.milestoneId);
    set("milestone_id", input.milestoneId);
    events.push({ type: "milestone", to: input.milestoneId });
  }
  if (input.startDate !== undefined || input.dueDate !== undefined)
    checkRange(input.startDate !== undefined ? normDate(input.startDate) : issue.start_date, input.dueDate !== undefined ? normDate(input.dueDate) : issue.due_date);
  if (input.startDate !== undefined) set("start_date", normDate(input.startDate));
  if (input.dueDate !== undefined) set("due_date", normDate(input.dueDate));
  if (input.estimate !== undefined) set("estimate", input.estimate);
  if (input.labels !== undefined) {
    const want = await resolveLabels(env, repo.id, input.labels);
    const have = issue.labels ?? [];
    const add = want.filter((w) => !have.some((h) => h.id === w.id));
    const rem = have.filter((h) => !want.some((w) => w.id === h.id));
    const stmts = [
      ...add.map((l) => env.DB.prepare("INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)").bind(issue.id, l.id)),
      ...rem.map((l) => env.DB.prepare("DELETE FROM issue_labels WHERE issue_id = ? AND label_id = ?").bind(issue.id, l.id)),
    ];
    if (stmts.length) await env.DB.batch(stmts);
    if (add.length || rem.length) events.push({ type: "labels", added: add.map((l) => l.name), removed: rem.map((l) => l.name) });
  }
  if (sets.length) {
    set("updated_at", now());
    await env.DB.prepare(`UPDATE issues SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, issue.id).run();
  }
  for (const e of events) await addEvent(env, repo.id, "issue", issue.id, actor?.id ?? null, e);
  if (newState !== issue.state) {
    await logActivity(env, repo.id, actor?.id ?? null, newState === "closed" ? "issue.close" : "issue.reopen", { number, title: issue.title });
    emit(env, waitUntil, { kind: "issue", repoId: repo.id, actorId: actor?.id ?? null, action: newState === "closed" ? "closed" : "reopened", issueNumber: number });
  } else if (events.length) emit(env, waitUntil, { kind: "issue", repoId: repo.id, actorId: actor?.id ?? null, action: "edited", issueNumber: number });
  return (await getIssue(env, repo.id, number))!;
}

export async function moveIssue(env: Env, repo: Repo, actor: User | null, number: number, status: string, position: number, waitUntil: (p: Promise<unknown>) => void) {
  const issue = await updateIssue(env, repo, actor, number, { status }, waitUntil);
  await env.DB.prepare("UPDATE issues SET position = ? WHERE id = ?").bind(position, issue.id).run();
  return issue;
}

export async function listComments(env: Env, type: "issue" | "mr", targetId: number): Promise<Comment[]> {
  const r = await env.DB.prepare("SELECT c.*, u.username AS author_name FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.target_type = ? AND c.target_id = ? ORDER BY c.created_at, c.id")
    .bind(type, targetId)
    .all<Comment>();
  return r.results;
}

export async function addComment(
  env: Env,
  repo: Repo,
  actor: User | null,
  type: "issue" | "mr",
  target: { id: number; number: number },
  body: string,
  waitUntil: (p: Promise<unknown>) => void,
  inline?: { path: string; line: number; side: "old" | "new"; commit?: string },
): Promise<Comment> {
  if (!body.trim()) throw new HttpError(400, "comment body is required");
  const t = now();
  const row = await env.DB.prepare(
    "INSERT INTO comments (repo_id, target_type, target_id, author_id, kind, body, path, line, side, commit_oid, created_at, updated_at) VALUES (?, ?, ?, ?, 'comment', ?, ?, ?, ?, ?, ?, ?) RETURNING id",
  )
    .bind(repo.id, type, target.id, actor?.id ?? null, body, inline?.path ?? null, inline?.line ?? null, inline?.side ?? null, inline?.commit ?? null, t, t)
    .first<{ id: number }>();
  await env.DB.prepare(`UPDATE ${type === "issue" ? "issues" : "merge_requests"} SET updated_at = ? WHERE id = ?`).bind(t, target.id).run();
  await logActivity(env, repo.id, actor?.id ?? null, type === "issue" ? "issue.comment" : "mr.comment", { number: target.number });
  if (type === "issue") emit(env, waitUntil, { kind: "issue_comment", repoId: repo.id, actorId: actor?.id ?? null, issueNumber: target.number, commentId: row!.id });
  else emit(env, waitUntil, { kind: "merge_request", repoId: repo.id, actorId: actor?.id ?? null, action: "commented", number: target.number });
  return (await env.DB.prepare("SELECT c.*, u.username AS author_name FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.id = ?").bind(row!.id).first<Comment>())!;
}

export async function editComment(env: Env, actor: User, repoId: string, id: number, body: string, isAdmin: boolean) {
  const c = await env.DB.prepare("SELECT * FROM comments WHERE id = ? AND repo_id = ?").bind(id, repoId).first<Comment>();
  if (!c) throw new HttpError(404, "comment not found");
  if (c.author_id !== actor.id && !isAdmin) throw new HttpError(403, "not your comment");
  if (!body.trim()) throw new HttpError(400, "comment body is required");
  await env.DB.prepare("UPDATE comments SET body = ?, updated_at = ? WHERE id = ?").bind(body, now(), id).run();
}

export async function deleteComment(env: Env, actor: User, repoId: string, id: number, isAdmin: boolean) {
  const c = await env.DB.prepare("SELECT * FROM comments WHERE id = ? AND repo_id = ?").bind(id, repoId).first<Comment>();
  if (!c) throw new HttpError(404, "comment not found");
  if (c.author_id !== actor.id && !isAdmin) throw new HttpError(403, "not your comment");
  await env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
  return c;
}

// ------------------------------------------------------------------ labels & milestones
export async function listLabels(env: Env, repoId: string) {
  const r = await env.DB.prepare(
    "SELECT l.*, (SELECT COUNT(*) FROM issue_labels il JOIN issues i ON i.id = il.issue_id WHERE il.label_id = l.id AND i.state = 'open') AS open_count FROM labels l WHERE l.repo_id = ? ORDER BY l.name",
  )
    .bind(repoId)
    .all<Label & { open_count: number }>();
  return r.results;
}

export async function upsertLabel(env: Env, repoId: string, input: { id?: number; name: string; color?: string; description?: string }) {
  const name = (input.name ?? "").trim();
  if (!name) throw new HttpError(400, "label name required");
  if (input.id && (await env.DB.prepare("SELECT 1 FROM labels WHERE repo_id = ? AND name = ? AND id != ?").bind(repoId, name, input.id).first())) throw new HttpError(409, `A label named '${name}' already exists`);
  const color = /^#[0-9a-fA-F]{6}$/.test(input.color ?? "") ? input.color! : "#8b949e";
  if (input.id) await env.DB.prepare("UPDATE labels SET name = ?, color = ?, description = ? WHERE id = ? AND repo_id = ?").bind(name, color, input.description ?? "", input.id, repoId).run();
  else await env.DB.prepare("INSERT INTO labels (repo_id, name, color, description) VALUES (?, ?, ?, ?) ON CONFLICT(repo_id, name) DO UPDATE SET color = excluded.color, description = excluded.description").bind(repoId, name, color, input.description ?? "").run();
}

export async function deleteLabel(env: Env, repoId: string, id: number) {
  await env.DB.batch([env.DB.prepare("DELETE FROM issue_labels WHERE label_id IN (SELECT id FROM labels WHERE id = ? AND repo_id = ?)").bind(id, repoId), env.DB.prepare("DELETE FROM labels WHERE id = ? AND repo_id = ?").bind(id, repoId)]);
}

const MS_SELECT = `SELECT m.*, ro.username AS repo_owner, r.name AS repo_name,
  (SELECT COUNT(*) FROM issues i WHERE i.milestone_id = m.id AND i.state = 'open') AS open_issues,
  (SELECT COUNT(*) FROM issues i WHERE i.milestone_id = m.id AND i.state = 'closed') AS closed_issues
  FROM milestones m JOIN repos r ON r.id = m.repo_id JOIN users ro ON ro.id = r.owner_id`;

export async function listMilestones(env: Env, repoIds: string[], state: "open" | "closed" | "all" = "all"): Promise<Milestone[]> {
  if (!repoIds.length) return [];
  const st = state === "all" ? "" : " AND m.state = ?";
  const r = await env.DB.prepare(`${MS_SELECT} WHERE m.repo_id IN ${IN_JSON}${st} ORDER BY m.due_date IS NULL, m.due_date, m.start_date, m.id`)
    .bind(JSON.stringify(repoIds), ...(state === "all" ? [] : [state]))
    .all<Milestone>();
  return r.results;
}

export async function getMilestone(env: Env, repoId: string, id: number) {
  return env.DB.prepare(`${MS_SELECT} WHERE m.repo_id = ? AND m.id = ?`).bind(repoId, id).first<Milestone>();
}

export async function upsertMilestone(env: Env, repoId: string, input: { id?: number; title: string; description?: string; startDate?: string | null; dueDate?: string | null; state?: "open" | "closed" }) {
  const title = (input.title ?? "").trim();
  if (!title) throw new HttpError(400, "title required");
  if (input.state !== undefined && input.state !== "open" && input.state !== "closed") throw new HttpError(400, "state must be 'open' or 'closed'");
  const sd = normDate(input.startDate);
  const dd = normDate(input.dueDate);
  if (sd && dd && sd > dd) throw new HttpError(400, "start date must be before due date");
  if (input.id) {
    await env.DB.prepare("UPDATE milestones SET title = ?, description = ?, start_date = ?, due_date = ?, state = ? WHERE id = ? AND repo_id = ?")
      .bind(title, input.description ?? "", sd, dd, input.state ?? "open", input.id, repoId)
      .run();
    return input.id;
  }
  const r = await env.DB.prepare("INSERT INTO milestones (repo_id, title, description, start_date, due_date, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .bind(repoId, title, input.description ?? "", sd, dd, input.state ?? "open", now())
    .first<{ id: number }>();
  return r!.id;
}

export async function deleteMilestone(env: Env, repoId: string, id: number) {
  await env.DB.batch([env.DB.prepare("UPDATE issues SET milestone_id = NULL WHERE milestone_id = ? AND repo_id = ?").bind(id, repoId), env.DB.prepare("DELETE FROM milestones WHERE id = ? AND repo_id = ?").bind(id, repoId)]);
}

export async function roadmapData(env: Env, repoIds: string[]) {
  const milestones = await listMilestones(env, repoIds, "all");
  const { issues } = await listIssues(env, repoIds, { state: "all", limit: 500, scheduled: true });
  return { milestones, issues };
}

// ------------------------------------------------------------------ merge requests
const MR_SELECT = `SELECT mr.*, au.username AS author_name, mb.username AS merged_by_name,
  (SELECT COUNT(*) FROM comments c WHERE c.target_type = 'mr' AND c.target_id = mr.id AND c.kind = 'comment') AS comment_count
  FROM merge_requests mr LEFT JOIN users au ON au.id = mr.author_id LEFT JOIN users mb ON mb.id = mr.merged_by`;

/** A merge request from or into a hidden branch is hidden as a whole. */
export function mrHidden(mr: { source_branch: string; target_branch: string }, hidden: string[]) {
  return hidden.length > 0 && (matchesAny("refs/heads/" + mr.source_branch, hidden) || matchesAny("refs/heads/" + mr.target_branch, hidden));
}

export async function listMRs(env: Env, repoId: string, state: "open" | "merged" | "closed" | "all" = "open", limit = 50, offset = 0, hidden: string[] = []) {
  const st = state === "all" ? "" : " AND mr.state = ?";
  const r = await env.DB.prepare(`${MR_SELECT} WHERE mr.repo_id = ?${st} ORDER BY mr.updated_at DESC LIMIT ? OFFSET ?`)
    .bind(repoId, ...(state === "all" ? [] : [state]), limit, offset)
    .all<MergeRequest>();
  if (hidden.length) {
    const all = await env.DB.prepare("SELECT state, source_branch, target_branch FROM merge_requests WHERE repo_id = ?").bind(repoId).all<{ state: string; source_branch: string; target_branch: string }>();
    const counts: Record<string, number> = {};
    for (const m of all.results) if (!mrHidden(m, hidden)) counts[m.state] = (counts[m.state] ?? 0) + 1;
    return { mrs: r.results.filter((m) => !mrHidden(m, hidden)), counts };
  }
  const counts = await env.DB.prepare("SELECT state, COUNT(*) AS n FROM merge_requests WHERE repo_id = ? GROUP BY state").bind(repoId).all<{ state: string; n: number }>();
  return { mrs: r.results, counts: Object.fromEntries(counts.results.map((c) => [c.state, c.n])) as Record<string, number> };
}

export async function getMR(env: Env, repoId: string, number: number) {
  return env.DB.prepare(`${MR_SELECT} WHERE mr.repo_id = ? AND mr.number = ?`).bind(repoId, number).first<MergeRequest>();
}

export async function createMR(
  env: Env,
  repo: Repo,
  actor: User | null,
  input: { title: string; body?: string; source: string; target?: string; draft?: boolean },
  hidden: string[],
  waitUntil: (p: Promise<unknown>) => void,
): Promise<MergeRequest> {
  const target = input.target || repo.default_branch;
  if (input.source === target) throw new HttpError(400, "source and target branch must differ");
  const stub = repoStub(env, repo);
  const src = await stub.rpcResolve("refs/heads/" + input.source, hidden);
  const tgt = await stub.rpcResolve("refs/heads/" + target, hidden);
  if (!src) throw new HttpError(400, `source branch '${input.source}' not found`);
  if (!tgt) throw new HttpError(400, `target branch '${target}' not found`);
  const existing = await env.DB.prepare("SELECT number FROM merge_requests WHERE repo_id = ? AND source_branch = ? AND target_branch = ? AND state = 'open'")
    .bind(repo.id, input.source, target)
    .first<{ number: number }>();
  if (existing) throw new HttpError(409, `merge request !${existing.number} already exists for this branch`);
  const title = (input.title || input.source).trim();
  const t = now();
  const r = await env.DB.prepare(
    `INSERT INTO merge_requests (repo_id, number, title, body, draft, source_branch, target_branch, head_oid, author_id, created_at, updated_at)
     VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM merge_requests WHERE repo_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number`,
  )
    .bind(repo.id, repo.id, title, input.body ?? "", input.draft ? 1 : 0, input.source, target, src, actor?.id ?? null, t, t)
    .first<{ number: number }>();
  await logActivity(env, repo.id, actor?.id ?? null, "mr.open", { number: r!.number, title });
  emit(env, waitUntil, { kind: "merge_request", repoId: repo.id, actorId: actor?.id ?? null, action: "opened", number: r!.number });
  return (await getMR(env, repo.id, r!.number))!;
}

export async function updateMR(
  env: Env,
  repo: Repo,
  actor: User | null,
  number: number,
  input: { title?: string; body?: string; state?: "open" | "closed"; draft?: boolean; target?: string },
  waitUntil: (p: Promise<unknown>) => void,
) {
  const mr = await getMR(env, repo.id, number);
  if (!mr) throw new HttpError(404, "merge request not found");
  if (mr.state === "merged" && input.state) throw new HttpError(400, "merge request is already merged");
  // "merged" is only ever set by actually merging
  if (input.state !== undefined && input.state !== "open" && input.state !== "closed") throw new HttpError(400, "state must be 'open' or 'closed' (use merge to merge)");
  if (input.target !== undefined && input.target !== mr.target_branch) {
    if (input.target === mr.source_branch) throw new HttpError(400, "target branch must differ from the source branch");
    if (!(await repoStub(env, repo).rpcResolve("refs/heads/" + input.target, []))) throw new HttpError(400, `target branch '${input.target}' not found`);
  }
  if (mr.state === "merged" && input.target !== undefined && input.target !== mr.target_branch) throw new HttpError(400, "merge request is already merged");
  if ((input.state ?? mr.state) === "open" && (mr.state !== "open" || (input.target ?? mr.target_branch) !== mr.target_branch)) {
    const other = await env.DB.prepare("SELECT number FROM merge_requests WHERE repo_id = ? AND source_branch = ? AND target_branch = ? AND state = 'open' AND id != ?")
      .bind(repo.id, mr.source_branch, input.target ?? mr.target_branch, mr.id)
      .first<{ number: number }>();
    if (other) throw new HttpError(409, `merge request !${other.number} already exists for this branch`);
  }
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (input.title !== undefined && input.title.trim()) {
    sets.push("title = ?");
    binds.push(input.title.trim());
  }
  if (input.body !== undefined) {
    sets.push("body = ?");
    binds.push(input.body);
  }
  if (input.draft !== undefined) {
    sets.push("draft = ?");
    binds.push(input.draft ? 1 : 0);
  }
  if (input.target !== undefined && input.target !== mr.target_branch) {
    sets.push("target_branch = ?");
    binds.push(input.target);
    await addEvent(env, repo.id, "mr", mr.id, actor?.id ?? null, { type: "retargeted", to: input.target });
  }
  if (input.state && input.state !== mr.state) {
    sets.push("state = ?", "closed_at = ?");
    binds.push(input.state, input.state === "closed" ? now() : null);
    await addEvent(env, repo.id, "mr", mr.id, actor?.id ?? null, { type: input.state === "closed" ? "closed" : "reopened" });
    emit(env, waitUntil, { kind: "merge_request", repoId: repo.id, actorId: actor?.id ?? null, action: input.state === "closed" ? "closed" : "reopened", number });
  }
  if (sets.length) {
    sets.push("updated_at = ?");
    binds.push(now());
    await env.DB.prepare(`UPDATE merge_requests SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, mr.id).run();
  }
  return (await getMR(env, repo.id, number))!;
}

/**
 * What a merged request brought in, compared with the target as it was before the merge (the target contains it now).
 * Merges recorded without that base fall back to the merge commit's first parent.
 */
export async function mergedChanges(env: Env, repo: Repo, mr: MergeRequest, comments: Comment[]) {
  if (mr.state !== "merged" || !mr.merge_commit || !mr.head_oid) return null;
  const stub = repoStub(env, repo);
  const ev = comments.map((c) => (c.data ? (JSON.parse(c.data) as { type?: string; base?: string }) : {})).find((d) => d.type === "merged" && d.base);
  try {
    const base = ev?.base ?? (await stub.rpcCommit(mr.merge_commit)).parents[0];
    return base && base !== mr.head_oid ? { head: mr.head_oid, cmp: await stub.rpcCompare(base, mr.head_oid) } : null;
  } catch {
    return null;
  }
}

const CLOSE_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)/gi;
export function closingRefs(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(CLOSE_RE)) out.add(parseInt(m[1], 10));
  return [...out];
}

export async function closeIssuesFrom(env: Env, repo: Repo, actor: User | null, text: string, via: Record<string, unknown>, waitUntil: (p: Promise<unknown>) => void) {
  for (const n of closingRefs(text)) {
    const issue = await getIssue(env, repo.id, n);
    if (!issue || issue.state === "closed") continue;
    await updateIssue(env, repo, actor, n, { state: "closed", stateReason: "completed" }, waitUntil);
    await addEvent(env, repo.id, "issue", issue.id, actor?.id ?? null, { type: "closed_by", ...via });
  }
}

export async function mergeMR(
  env: Env,
  repo: Repo,
  actor: User,
  number: number,
  opts: { method: "merge" | "squash" | "ff"; message?: string; deleteBranch?: boolean },
  waitUntil: (p: Promise<unknown>) => void,
) {
  const mr = await getMR(env, repo.id, number);
  if (!mr) throw new HttpError(404, "merge request not found");
  if (mr.state !== "open") throw new HttpError(400, "merge request is not open");
  if (mr.draft) throw new HttpError(400, "merge request is a draft");
  if (!["merge", "squash", "ff"].includes(opts.method)) throw new HttpError(400, "method must be merge, squash or ff");
  const stub = repoStub(env, repo);
  const src = await stub.rpcResolve("refs/heads/" + mr.source_branch, []);
  if (!src) throw new HttpError(400, "source branch no longer exists");
  const defaultMsg =
    opts.method === "squash"
      ? `${mr.title} (!${mr.number})\n\n${mr.body}`.trim()
      : `Merge branch '${mr.source_branch}' into '${mr.target_branch}'\n\n${mr.title}\n\nSee merge request !${mr.number}`;
  const before = await stub.rpcResolve("refs/heads/" + mr.target_branch, []);
  let result;
  try {
    result = await stub.rpcMerge({ targetRef: "refs/heads/" + mr.target_branch, source: src, method: opts.method, message: opts.message?.trim() || defaultMsg, author: personFor(actor) });
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  const t = now();
  await env.DB.prepare("UPDATE merge_requests SET state = 'merged', merged_by = ?, merge_commit = ?, merged_at = ?, head_oid = ?, updated_at = ? WHERE id = ?")
    .bind(actor.id, result.oid, t, src, t, mr.id)
    .run();
  await addEvent(env, repo.id, "mr", mr.id, actor.id, { type: "merged", commit: result.oid, method: opts.method, base: before ?? undefined });
  await logActivity(env, repo.id, actor.id, "mr.merge", { number, title: mr.title });
  await closeIssuesFrom(env, repo, actor, `${mr.title}\n${mr.body}`, { mr: number }, waitUntil);
  const sourceRef = "refs/heads/" + mr.source_branch;
  let deleted = false;
  // the same limits as deleting a branch anywhere else: never the default branch or a protected one
  const rule = (await getBranchRules(env, repo.id)).find((r) => matchesAny(sourceRef, [r.pattern]));
  if (opts.deleteBranch && mr.source_branch !== repo.default_branch && (!rule || rule.allow_delete)) {
    try {
      await stub.rpcUpdateRef(sourceRef, src, "0".repeat(40));
      deleted = true;
    } catch (e) {
      console.warn("delete source branch failed", e);
    }
  }
  emit(env, waitUntil, { kind: "merge_request", repoId: repo.id, actorId: actor.id, action: "merged", number });
  emit(env, waitUntil, { kind: "push", repoId: repo.id, actorId: actor.id, updates: [{ ref: "refs/heads/" + mr.target_branch, old: before ?? "", new: result.oid, viaMerge: true }, ...(deleted ? [{ ref: sourceRef, old: src, new: "0".repeat(40) }] : [])] });
  return result;
}

export { parseJsonArray };
