/** @jsxImportSource hono/jsx */
import type { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import { waitUntil } from "../lib/ctx";
import * as S from "../lib/services";
import { HttpError } from "../lib/services";
import type { Issue, Milestone, Comment, User } from "../lib/db";
import { Icon, Time, Markdown, Avatar, LabelPill, MarkdownEditor, Layout, Flash } from "./components";
import { type RV, repoView, RepoPage, redirect, EmptyState, flashFrom } from "./common";
import { PromptCard, issuePrompt } from "./prompts";

export const STATUS_COLORS: Record<string, string> = { backlog: "#8b949e", todo: "#0969da", in_progress: "#bf8700", in_review: "#8250df", done: "#1a7f37" };
const statusLabel = (k: string) => S.STATUSES.find((s) => s.key === k)?.label ?? k;

/** People to pick as assignee: everyone for those who can assign, otherwise only who is assigned here (no account directory for visitors). */
async function people(v: RV): Promise<User[]> {
  if (v.canTriage) return (await v.c.env.DB.prepare("SELECT * FROM users WHERE is_service = 0 ORDER BY username").all<User>()).results;
  return (await v.c.env.DB.prepare("SELECT DISTINCT u.* FROM issues i JOIN users u ON u.id = i.assignee_id WHERE i.repo_id = ? ORDER BY u.username").bind(v.rc.repo.id).all<User>()).results;
}

export function IssueRow({ i, base, showRepo }: { i: Issue; base: string; showRepo?: boolean }) {
  const href = showRepo ? `/${i.repo_owner}/${i.repo_name}/issues/${i.number}` : `${base}/issues/${i.number}`;
  const overdue = i.state === "open" && i.due_date && i.due_date < new Date().toISOString().slice(0, 10);
  return (
    <div class="item issue-row">
      <Icon name={i.state === "open" ? "issue" : "issueClosed"} class={`state-icon ${i.state}`} />
      <div class="grow">
        <div class="row wrap" style="gap:6px">
          {showRepo ? (
            <a class="muted" href={`/${i.repo_owner}/${i.repo_name}`}>
              {i.repo_owner}/{i.repo_name}
            </a>
          ) : null}
          <a class="title" href={href}>
            {i.title}
          </a>
          {(i.labels ?? []).map((l) => (
            <LabelPill name={l.name} color={l.color} />
          ))}
          {i.priority !== "none" ? <span class={`prio ${i.priority}`}>{i.priority}</span> : null}
        </div>
        <div class="meta">
          #{i.number} {i.state === "open" ? "opened" : "closed"} <Time ts={i.state === "open" ? i.created_at : i.closed_at} /> by {i.author_name ?? "ghost"}
          {i.milestone_title ? (
            <>
              {" "}
              · <Icon name="milestone" /> {i.milestone_title}
            </>
          ) : null}
          {" · "}
          <span style={`color:${STATUS_COLORS[i.status] ?? "inherit"}`}>● {statusLabel(i.status)}</span>
          {i.due_date ? (
            <span style={overdue ? "color:var(--red);font-weight:600" : ""}>
              {" "}
              · <Icon name="calendar" /> due {i.due_date}
            </span>
          ) : null}
        </div>
      </div>
      {i.assignee_name ? <Avatar name={i.assignee_name} size="sm" /> : null}
      {i.comment_count ? (
        <span class="small muted nowrap">
          <Icon name="comment" /> {i.comment_count}
        </span>
      ) : null}
    </div>
  );
}

async function issuesList(v: RV) {
  const q = v.c.req.query();
  const page = Math.max(1, parseInt(q.page ?? "1", 10) || 1);
  const state = (q.state as "open" | "closed" | "all") ?? "open";
  const filter: S.IssueFilter = {
    state,
    q: q.q,
    label: q.label,
    milestoneId: q.milestone === "none" ? "none" : q.milestone ? parseInt(q.milestone, 10) : undefined,
    assignee: q.assignee,
    status: q.status,
    sort: (q.sort as "created") ?? "created",
    limit: 30,
    offset: (page - 1) * 30,
  };
  const [{ issues, total }, labels, milestones, openCount, closedCount, users] = await Promise.all([
    S.listIssues(v.c.env, [v.rc.repo.id], filter),
    S.listLabels(v.c.env, v.rc.repo.id),
    S.listMilestones(v.c.env, [v.rc.repo.id], "open"),
    S.listIssues(v.c.env, [v.rc.repo.id], { ...filter, state: "open", limit: 1, offset: 0 }).then((r) => r.total),
    S.listIssues(v.c.env, [v.rc.repo.id], { ...filter, state: "closed", limit: 1, offset: 0 }).then((r) => r.total),
    people(v),
  ]);
  const link = (over: Record<string, string | undefined>) => {
    const sp = new URLSearchParams();
    const merged = { state, q: q.q, label: q.label, milestone: q.milestone, assignee: q.assignee, status: q.status, sort: q.sort, ...over };
    for (const [k, val] of Object.entries(merged)) if (val) sp.set(k, val);
    return `${v.base}/issues?${sp.toString()}`;
  };
  const body = (
    <>
      <div class="filters">
        <form method="get" class="row grow">
          <input type="search" name="q" value={q.q ?? ""} placeholder="Search issues by title, body or #number" />
          <input type="hidden" name="state" value={state} />
          {q.label ? <input type="hidden" name="label" value={q.label} /> : null}
          {q.milestone ? <input type="hidden" name="milestone" value={q.milestone} /> : null}
          {q.assignee ? <input type="hidden" name="assignee" value={q.assignee} /> : null}
          {q.status ? <input type="hidden" name="status" value={q.status} /> : null}
          {q.sort ? <input type="hidden" name="sort" value={q.sort} /> : null}
        </form>
        <a class="btn" href={`${v.base}/labels`}>
          <Icon name="tag" /> Labels
        </a>
        <a class="btn" href={`${v.base}/milestones`}>
          <Icon name="milestone" /> Milestones
        </a>
        {v.user ? (
          <a class="btn primary" href={`${v.base}/issues/new`}>
            New issue
          </a>
        ) : null}
      </div>
      <div class="box">
        <div class="box-head">
          <span class="state-tabs row gap16">
            <a href={link({ state: "open", page: undefined })} class={state === "open" ? "on" : ""}>
              <Icon name="issue" /> {openCount} Open
            </a>
            <a href={link({ state: "closed" })} class={state === "closed" ? "on" : ""}>
              <Icon name="check" /> {closedCount} Closed
            </a>
          </span>
          <div class="right row">
            <details class="dropdown">
              <summary class="btn sm ghost">Label ▾</summary>
              <div class="menu">
                <a href={link({ label: undefined })}>Any label</a>
                {labels.map((l) => (
                  <a href={link({ label: l.name })} class={q.label === l.name ? "sel" : ""}>
                    <LabelPill name={l.name} color={l.color} />
                  </a>
                ))}
              </div>
            </details>
            <details class="dropdown">
              <summary class="btn sm ghost">Milestone ▾</summary>
              <div class="menu">
                <a href={link({ milestone: undefined })}>Any milestone</a>
                <a href={link({ milestone: "none" })}>No milestone</a>
                {milestones.map((m) => (
                  <a href={link({ milestone: String(m.id) })}>{m.title}</a>
                ))}
              </div>
            </details>
            <details class="dropdown">
              <summary class="btn sm ghost">Assignee ▾</summary>
              <div class="menu">
                <a href={link({ assignee: undefined })}>Anyone</a>
                <a href={link({ assignee: "none" })}>Unassigned</a>
                {users.map((u) => (
                  <a href={link({ assignee: u.username })}>
                    <Avatar name={u.username} size="sm" /> {u.username}
                  </a>
                ))}
              </div>
            </details>
            <details class="dropdown">
              <summary class="btn sm ghost">Status ▾</summary>
              <div class="menu">
                <a href={link({ status: undefined })}>Any status</a>
                {S.STATUSES.map((s) => (
                  <a href={link({ status: s.key })}>
                    <span style={`color:${STATUS_COLORS[s.key]}`}>●</span> {s.label}
                  </a>
                ))}
              </div>
            </details>
            <details class="dropdown">
              <summary class="btn sm ghost">Sort ▾</summary>
              <div class="menu">
                {[
                  ["created", "Newest"],
                  ["updated", "Recently updated"],
                  ["priority", "Priority"],
                  ["due", "Due date"],
                ].map(([k, l]) => (
                  <a href={link({ sort: k })} class={(q.sort ?? "created") === k ? "sel" : ""}>
                    {l}
                  </a>
                ))}
              </div>
            </details>
          </div>
        </div>
        <div class="list">
          {issues.length ? issues.map((i) => <IssueRow i={i} base={v.base} />) : <EmptyState icon="issue" title={q.q || q.label || q.milestone ? "No issues match your filters" : `No ${state === "closed" ? "closed" : "open"} issues`} />}
        </div>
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
    </>
  );
  return RepoPage(v, "issues", "Issues", body);
}

function TriageFields({ v, issue, labels, milestones, users }: { v: RV; issue?: Issue | null; labels: { id: number; name: string; color: string }[]; milestones: Milestone[]; users: User[] }) {
  const has = (n: string) => (issue?.labels ?? []).some((l) => l.name === n);
  return (
    <>
      <div class="side-sect">
        <h4>Status</h4>
        <select name="status">
          {S.STATUSES.map((s) => (
            <option value={s.key} selected={(issue?.status ?? "todo") === s.key}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      <div class="side-sect">
        <h4>Assignee</h4>
        <select name="assignee">
          <option value="">Unassigned</option>
          {users.map((u) => (
            <option value={u.username} selected={issue?.assignee_name === u.username}>
              {u.username}
            </option>
          ))}
        </select>
      </div>
      <div class="side-sect">
        <h4>
          Labels{" "}
          <a href={`${v.base}/labels`} class="small">
            edit
          </a>
        </h4>
        <input type="hidden" name="labels_present" value="1" />
        <div class="col" style="gap:4px;max-height:200px;overflow:auto">
          {labels.map((l) => (
            <label class="check" style="margin:0">
              <input type="checkbox" name="labels" value={l.name} checked={has(l.name)} /> <LabelPill name={l.name} color={l.color} />
            </label>
          ))}
        </div>
      </div>
      <div class="side-sect">
        <h4>Milestone</h4>
        <select name="milestone">
          <option value="">No milestone</option>
          {milestones.map((m) => (
            <option value={m.id} selected={issue?.milestone_id === m.id}>
              {m.title}
            </option>
          ))}
        </select>
      </div>
      <div class="side-sect">
        <h4>Priority</h4>
        <select name="priority">
          {S.PRIORITIES.map((p) => (
            <option value={p} selected={(issue?.priority ?? "none") === p}>
              {p}
            </option>
          ))}
        </select>
      </div>
      <div class="side-sect">
        <h4>Schedule</h4>
        <div class="row">
          <input type="date" name="start_date" value={issue?.start_date ?? ""} title="Start date" />
          <input type="date" name="due_date" value={issue?.due_date ?? ""} title="Due date" />
        </div>
        <div class="small muted mt8">Start → due (shown on the roadmap)</div>
      </div>
      <div class="side-sect">
        <h4>Estimate (points)</h4>
        <input type="number" name="estimate" min="0" value={issue?.estimate ?? ""} />
      </div>
    </>
  );
}

function triageInput(f: FormData): S.IssueInput {
  const i: S.IssueInput = {};
  if (f.has("status")) i.status = String(f.get("status"));
  if (f.has("assignee")) i.assignee = String(f.get("assignee")) || null;
  if (f.has("labels_present")) i.labels = f.getAll("labels").map(String);
  if (f.has("milestone")) i.milestoneId = f.get("milestone") ? parseInt(String(f.get("milestone")), 10) : null;
  if (f.has("priority")) i.priority = String(f.get("priority"));
  if (f.has("start_date")) i.startDate = String(f.get("start_date")) || null;
  if (f.has("due_date")) i.dueDate = String(f.get("due_date")) || null;
  if (f.has("estimate")) i.estimate = f.get("estimate") ? parseInt(String(f.get("estimate")), 10) : null;
  return i;
}

async function newIssuePage(v: RV) {
  const [labels, milestones, users] = await Promise.all([S.listLabels(v.c.env, v.rc.repo.id), S.listMilestones(v.c.env, [v.rc.repo.id], "open"), people(v)]);
  const pre = v.c.req.query();
  const body = (
    <form method="post" action={`${v.base}/issues/new`} class="layout-issue">
      <div>
        <div class="field">
          <input type="text" name="title" placeholder="Title" required autofocus style="width:100%;font-size:16px;padding:8px 12px" value={pre.title ?? ""} />
        </div>
        <MarkdownEditor name="body" placeholder="Describe the issue (Markdown supported)" rows={12} value={pre.body} />
        <div class="row mt16">
          <button class="btn green" type="submit">
            Submit new issue
          </button>
        </div>
      </div>
      <aside>{v.canTriage ? <TriageFields v={v} issue={pre.status || pre.milestone ? ({ status: pre.status || "todo", milestone_id: pre.milestone ? Number(pre.milestone) : null } as Issue) : null} labels={labels} milestones={milestones} users={users} /> : null}</aside>
    </form>
  );
  return RepoPage(v, "issues", "New issue", body);
}

function eventText(e: Record<string, unknown>, base: string) {
  switch (e.type) {
    case "closed":
      return <>closed this {e.reason === "not_planned" ? "as not planned" : "as completed"}</>;
    case "reopened":
      return <>reopened this</>;
    case "renamed":
      return (
        <>
          changed the title <del>{String(e.from)}</del> → <strong>{String(e.to)}</strong>
        </>
      );
    case "status":
      return (
        <>
          moved this from <strong>{statusLabel(String(e.from))}</strong> to <strong>{statusLabel(String(e.to))}</strong>
        </>
      );
    case "labels":
      return (
        <>
          {(e.added as string[]).length ? <>added {(e.added as string[]).map((x) => <code>{x} </code>)}</> : null}
          {(e.removed as string[]).length ? <> removed {(e.removed as string[]).map((x) => <code>{x} </code>)}</> : null}
        </>
      );
    case "assigned":
      return e.to ? <>assigned this to <strong>{String(e.to)}</strong></> : <>removed the assignee</>;
    case "milestone":
      return e.to ? <>set the milestone</> : <>removed the milestone</>;
    case "priority":
      return <>set priority to <strong>{String(e.to)}</strong></>;
    case "closed_by":
      return e.commit ? (
        <>
          closed this via commit <a class="sha" href={`${base}/commit/${e.commit}`}>{String(e.commit).slice(0, 8)}</a>
        </>
      ) : (
        <>
          closed this via merge request <a href={`${base}/merge_requests/${e.mr}`}>!{String(e.mr)}</a>
        </>
      );
    case "pushed":
      return (
        <>
          pushed {String(e.count ?? "")} commit{e.count === 1 ? "" : "s"}
          {(e.commits as { oid: string; summary: string }[] | undefined)?.length ? (
            <div class="col mt8" style="gap:2px">
              {(e.commits as { oid: string; summary: string }[]).map((c) => (
                <span>
                  <a class="sha" href={`${base}/commit/${c.oid}`}>{c.oid.slice(0, 8)}</a> {c.summary}
                </span>
              ))}
            </div>
          ) : null}
        </>
      );
    case "merged":
      return (
        <>
          merged commit <a class="sha" href={`${base}/commit/${e.commit}`}>{String(e.commit).slice(0, 8)}</a> {e.method === "push" ? "(merged by push)" : e.method === "squash" ? "(squashed)" : e.method === "ff" ? "(fast-forward)" : ""}
        </>
      );
    case "retargeted":
      return <>changed the target branch to <code>{String(e.to)}</code></>;
    case "source_deleted":
      return <>deleted the source branch</>;
    default:
      return <>{String(e.type)}</>;
  }
}

export function Timeline({ items, base, user, canAdmin, kind }: { items: Comment[]; base: string; user: User | null; canAdmin: boolean; kind: "issue" | "mr" }) {
  return (
    <>
      {items.map((c) =>
        c.kind === "event" ? (
          <div class="tl-event">
            <span class="dot">
              <Icon name={(() => {
                const t = c.data ? JSON.parse(c.data).type : "";
                return t === "closed" || t === "closed_by" ? "issueClosed" : t === "merged" ? "merge" : t === "pushed" ? "commit" : t === "labels" ? "tag" : t === "milestone" ? "milestone" : "clock";
              })()} />
            </span>
            <span>
              <strong>{c.author_name ?? "habegit"}</strong> {eventText(c.data ? JSON.parse(c.data) : {}, base)} <Time ts={c.created_at} />
            </span>
          </div>
        ) : (
          <div class="tl-comment" id={`c${c.id}`}>
            <Avatar name={c.author_name} size="md" />
            <div class="cbox">
              <div class="chead">
                <strong>{c.author_name ?? "ghost"}</strong>
                <span class="muted">
                  commented <a class="muted" href={`#c${c.id}`}><Time ts={c.created_at} /></a>
                  {c.path ? (
                    <>
                      {" "}
                      on <code>{c.path}:{c.line}</code>
                    </>
                  ) : null}
                  {c.updated_at > c.created_at + 5 ? " · edited" : ""}
                </span>
                {user && (user.id === c.author_id || canAdmin) ? (
                  <span class="right row">
                    <details class="dropdown">
                      <summary class="btn sm ghost">⋯</summary>
                      <div class="menu">
                        <a href={`#edit-${c.id}`} data-edit-comment={c.id}>
                          <Icon name="pencil" /> Edit
                        </a>
                        <form method="post" action={`${base}/comments/${c.id}/delete`} data-confirm="Delete this comment?">
                          <input type="hidden" name="back" value={kind} />
                          <button class="mi" type="submit">
                            <Icon name="trash" /> Delete
                          </button>
                        </form>
                      </div>
                    </details>
                  </span>
                ) : null}
              </div>
              <div class="cbody">
                <Markdown src={c.body} opts={{ repoBase: base }} compact />
                <form method="post" action={`${base}/comments/${c.id}/edit`} id={`edit-${c.id}`} style="display:none" class="mt8">
                  <textarea name="body">{c.body}</textarea>
                  <div class="row mt8">
                    <button class="btn primary sm" type="submit">
                      Update comment
                    </button>
                  </div>
                </form>
              </div>
            </div>
          </div>
        ),
      )}
    </>
  );
}

async function issuePage(v: RV, number: number) {
  const issue = await S.getIssue(v.c.env, v.rc.repo.id, number);
  if (!issue) throw new HttpError(404, "Issue not found");
  const [comments, labels, milestones, users] = await Promise.all([S.listComments(v.c.env, "issue", issue.id), S.listLabels(v.c.env, v.rc.repo.id), S.listMilestones(v.c.env, [v.rc.repo.id], "all"), people(v)]);
  const canEdit = v.canTriage || (v.user && v.user.id === issue.author_id);
  const body = (
    <>
      <div class="issue-head">
        <div class="row">
          <h1 class="grow" data-title-view>
            {issue.title} <span class="num">#{issue.number}</span>
          </h1>
          {canEdit ? (
            <button class="btn sm" type="button" data-toggle="#title-edit">
              Edit
            </button>
          ) : null}
          {v.user ? (
            <a class="btn sm primary" href={`${v.base}/issues/new`}>
              New issue
            </a>
          ) : null}
        </div>
        {canEdit ? (
          <form id="title-edit" method="post" action={`${v.base}/issues/${number}/update`} style="display:none" class="row mb8">
            <input type="text" name="title" value={issue.title} class="grow" />
            <button class="btn" type="submit">
              Save
            </button>
          </form>
        ) : null}
        <div class="row small muted">
          <span class={`badge ${issue.state}`}>
            <Icon name={issue.state === "open" ? "issue" : "issueClosed"} /> {issue.state === "open" ? "Open" : "Closed"}
          </span>
          <span>
            <strong>{issue.author_name ?? "ghost"}</strong> opened this issue <Time ts={issue.created_at} /> · {issue.comment_count ?? 0} comments
          </span>
        </div>
      </div>
      <div class="layout-issue">
        <div class="timeline">
          <div class="tl-comment">
            <Avatar name={issue.author_name} size="md" />
            <div class="cbox">
              <div class="chead">
                <strong>{issue.author_name ?? "ghost"}</strong> <span class="muted">opened <Time ts={issue.created_at} /></span>
                {canEdit ? (
                  <button class="btn sm ghost right" type="button" data-toggle="#body-edit">
                    <Icon name="pencil" />
                  </button>
                ) : null}
              </div>
              <div class="cbody">
                {issue.body ? <Markdown src={issue.body} opts={{ repoBase: v.base }} compact /> : <em class="muted">No description provided.</em>}
                {canEdit ? (
                  <form id="body-edit" method="post" action={`${v.base}/issues/${number}/update`} style="display:none" class="mt8">
                    <MarkdownEditor name="body" value={issue.body} />
                    <div class="row mt8">
                      <button class="btn primary sm" type="submit">
                        Update
                      </button>
                    </div>
                  </form>
                ) : null}
              </div>
            </div>
          </div>
          <Timeline items={comments} base={v.base} user={v.user} canAdmin={v.canAdmin} kind="issue" />
          {v.user ? (
            <form method="post" action={`${v.base}/issues/${number}/comment`} class="tl-comment">
              <Avatar name={v.user.username} size="md" />
              <div class="grow">
                <MarkdownEditor name="body" />
                <div class="row mt8" style="justify-content:flex-end">
                  {v.canTriage || v.user.id === issue.author_id ? (
                    issue.state === "open" ? (
                      <>
                        <button class="btn" type="submit" name="close" value="completed">
                          <Icon name="issueClosed" /> Close as completed
                        </button>
                        <button class="btn" type="submit" name="close" value="not_planned">
                          Close as not planned
                        </button>
                      </>
                    ) : (
                      <button class="btn" type="submit" name="reopen" value="1">
                        Reopen issue
                      </button>
                    )
                  ) : null}
                  <button class="btn green" type="submit">
                    Comment
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <div class="flash info">Sign in to comment.</div>
          )}
        </div>
        <aside>
          {v.canTriage ? (
            <form method="post" action={`${v.base}/issues/${number}/update`} data-autosubmit>
              <TriageFields v={v} issue={issue} labels={labels} milestones={milestones} users={users} />
              <noscript>
                <button class="btn mt8" type="submit">
                  Save
                </button>
              </noscript>
            </form>
          ) : (
            <>
              <div class="side-sect">
                <h4>Status</h4>
                {statusLabel(issue.status)}
              </div>
              <div class="side-sect">
                <h4>Assignee</h4>
                {issue.assignee_name ?? <span class="muted">No one</span>}
              </div>
              <div class="side-sect">
                <h4>Labels</h4>
                <div class="row wrap">{(issue.labels ?? []).map((l) => <LabelPill name={l.name} color={l.color} />)}</div>
              </div>
              <div class="side-sect">
                <h4>Milestone</h4>
                {issue.milestone_title ?? <span class="muted">None</span>}
              </div>
            </>
          )}
          {v.canWrite && issue.state === "open" ? (
            <div class="side-sect">
              <PromptCard prompts={[issuePrompt(v, issue)]} title="Hand this issue to your agent" compact />
            </div>
          ) : null}
          <div class="side-sect small muted">
            Reference this issue in commits with <code>fixes #{issue.number}</code> to close it automatically.
          </div>
        </aside>
      </div>
    </>
  );
  return RepoPage(v, "issues", `${issue.title} #${issue.number}`, body);
}

// ------------------------------------------------------------------ board
async function boardPage(v: RV) {
  const q = v.c.req.query();
  const ms = q.milestone ? parseInt(q.milestone, 10) : undefined;
  const [{ issues }, closed, milestones, labels] = await Promise.all([
    S.listIssues(v.c.env, [v.rc.repo.id], { state: "open", limit: 500, milestoneId: ms, label: q.label, assignee: q.assignee }),
    S.listIssues(v.c.env, [v.rc.repo.id], { state: "closed", limit: 30, sort: "updated", milestoneId: ms, label: q.label, assignee: q.assignee }),
    S.listMilestones(v.c.env, [v.rc.repo.id], "open"),
    S.listLabels(v.c.env, v.rc.repo.id),
  ]);
  const all = [...issues, ...closed.issues];
  const cols = S.STATUSES.map((s) => ({ ...s, items: all.filter((i) => (i.state === "closed" ? "done" : i.status) === s.key).sort((a, b) => a.position - b.position) }));
  const body = (
    <>
      <div class="filters">
        <form method="get" class="row" data-autosubmit>
          <select name="milestone">
            <option value="">All milestones</option>
            {milestones.map((m) => (
              <option value={m.id} selected={ms === m.id}>
                {m.title}
              </option>
            ))}
          </select>
          <select name="label">
            <option value="">All labels</option>
            {labels.map((l) => (
              <option value={l.name} selected={q.label === l.name}>
                {l.name}
              </option>
            ))}
          </select>
          {v.user ? (
            <select name="assignee">
              <option value="">Anyone</option>
              <option value={v.user.username} selected={q.assignee === v.user.username}>
                Assigned to me
              </option>
            </select>
          ) : null}
        </form>
        <span class="muted small">{v.canTriage ? "Drag cards between columns to change their status." : ""}</span>
        <a class="btn right" href={`${v.base}/roadmap`}>
          <Icon name="roadmap" /> Roadmap
        </a>
      </div>
      <div class="board" data-board={v.canTriage ? `/api/v1/repos/${v.rc.repo.owner}/${v.rc.repo.name}` : ""}>
        {cols.map((col) => (
          <div class="bcol">
            <div class="bcol-head">
              <span class="dotc" style={`background:${STATUS_COLORS[col.key]}`}></span>
              {col.label}
              <span class="counter">{col.items.length}</span>
            </div>
            <div class="bcol-body" data-status={col.key}>
              {col.items.map((i) => (
                <div class="card" draggable={v.canTriage ? "true" : "false"} data-number={i.number} data-position={i.position}>
                  <a class="ct" href={`${v.base}/issues/${i.number}`}>
                    {i.title}
                  </a>
                  <div class="cm">
                    <Icon name={i.state === "open" ? "issue" : "issueClosed"} class={`state-icon ${i.state}`} /> #{i.number}
                    {i.priority !== "none" ? <span class={`prio ${i.priority}`}>{i.priority}</span> : null}
                    {(i.labels ?? []).slice(0, 3).map((l) => (
                      <LabelPill name={l.name} color={l.color} />
                    ))}
                    {i.due_date ? (
                      <span>
                        <Icon name="calendar" /> {i.due_date.slice(5)}
                      </span>
                    ) : null}
                    {i.estimate ? <span class="counter">{i.estimate}</span> : null}
                    {i.assignee_name ? (
                      <span class="right">
                        <Avatar name={i.assignee_name} size="sm" />
                      </span>
                    ) : null}
                  </div>
                </div>
              ))}
              {v.canTriage && col.key !== "done" ? (
                <form method="post" action={`${v.base}/issues/new`} class="quick-add">
                  <input type="hidden" name="status" value={col.key} />
                  {ms ? <input type="hidden" name="milestone" value={ms} /> : null}
                  <input type="text" name="title" placeholder="+ Add issue" style="width:100%;font-size:13px;background:transparent;border-style:dashed" />
                  <input type="hidden" name="back" value="board" />
                </form>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </>
  );
  return RepoPage(v, "board", "Board", body, { wide: true });
}

// ------------------------------------------------------------------ roadmap
function parseDay(d: string) {
  return Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
}

export function Roadmap({ milestones, issues, from, months, showRepo, compact }: { milestones: Milestone[]; issues: Issue[]; from: string; months: number; showRepo?: boolean; compact?: boolean }) {
  const start = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, 1);
  const endD = new Date(start);
  endD.setUTCMonth(endD.getUTCMonth() + months);
  const end = endD.getTime();
  const span = end - start;
  const pct = (t: number) => Math.max(0, Math.min(100, ((t - start) / span) * 100));
  const today = Date.now();
  const monthCells: { label: string; w: number }[] = [];
  for (let i = 0; i < months; i++) {
    const a = new Date(start);
    a.setUTCMonth(a.getUTCMonth() + i);
    const b = new Date(start);
    b.setUTCMonth(b.getUTCMonth() + i + 1);
    monthCells.push({ label: a.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }), w: ((b.getTime() - a.getTime()) / span) * 100 });
  }
  const repoHref = (x: { repo_owner?: string; repo_name?: string }) => `/${x.repo_owner}/${x.repo_name}`;
  const bar = (s: number, e: number, cls: string, label: string, title: string, href: string, progress?: number) => {
    if (e < start || s > end) return null;
    const l = pct(s);
    const w = Math.max(pct(e) - l, 0.6);
    return (
      <a class={`rm-bar ${cls}`} style={`left:${l}%;width:${w}%`} title={title} href={href}>
        {progress !== undefined ? <i class="prog" style={`width:${progress}%`}></i> : null}
        <span>{label}</span>
      </a>
    );
  };
  const groups: { ms: Milestone | null; items: Issue[] }[] = milestones.map((m) => ({ ms: m, items: issues.filter((i) => i.milestone_id === m.id) }));
  const loose = issues.filter((i) => !i.milestone_id && (i.start_date || i.due_date));
  if (loose.length) groups.push({ ms: null, items: loose });
  const DAY = 86400000;
  return (
    <div class="roadmap">
      <div class="rm-grid">
        <div class="rm-row rm-head" style="grid-template-columns:var(--rm-label) 1fr">
          <div class="rm-label" style="background:var(--bg2)">
            <strong>{milestones.length} milestones</strong>
          </div>
          <div class="rm-track">
            <div class="rm-months">
              {monthCells.map((m) => (
                <div class="rm-month" style={`width:${m.w}%`}>
                  {m.label}
                </div>
              ))}
            </div>
          </div>
        </div>
        {groups.map((g) => {
          const m = g.ms;
          const total = m ? (m.open_issues ?? 0) + (m.closed_issues ?? 0) : 0;
          const prog = total ? Math.round(((m!.closed_issues ?? 0) / total) * 100) : 0;
          const ms_s = m ? (m.start_date ? parseDay(m.start_date) : m.created_at * 1000) : 0;
          const ms_e = m?.due_date ? parseDay(m.due_date) + DAY : ms_s + 14 * DAY;
          const late = m && m.state === "open" && m.due_date && parseDay(m.due_date) + DAY < today;
          return (
            <>
              <div class="rm-row ms">
                <div class="rm-label">
                  <Icon name="milestone" />
                  {m ? (
                    <a class="ellipsis" href={`${repoHref(m)}/milestones/${m.id}`} title={m.title}>
                      {showRepo ? <span class="muted">{m.repo_name} · </span> : null}
                      {m.title}
                    </a>
                  ) : (
                    <span class="muted">No milestone</span>
                  )}
                  {m ? <span class="small muted right">{prog}%</span> : null}
                </div>
                <div class="rm-track">
                  {m ? bar(ms_s, ms_e, `${late ? "late" : ""}`, `${m.title} · ${m.closed_issues}/${total}`, `${m.title}: ${m.start_date ?? "—"} → ${m.due_date ?? "no due date"} (${prog}% done)`, `${repoHref(m)}/milestones/${m.id}`, prog) : null}
                </div>
              </div>
              {!compact
                ? g.items.map((i) => {
                    const s = i.start_date ? parseDay(i.start_date) : i.due_date ? parseDay(i.due_date) : m ? ms_s : i.created_at * 1000;
                    const e = i.due_date ? parseDay(i.due_date) + DAY : i.start_date ? s + 7 * DAY : m ? ms_e : s + DAY;
                    const point = !i.start_date && !!i.due_date;
                    const href = `${repoHref(i)}/issues/${i.number}`;
                    const lateI = i.state === "open" && i.due_date && parseDay(i.due_date) + DAY < today;
                    return (
                      <div class="rm-row">
                        <div class="rm-label small">
                          <Icon name={i.state === "open" ? "issue" : "issueClosed"} class={`state-icon ${i.state}`} />
                          <a href={href} class="ellipsis" style="color:var(--fg)" title={i.title}>
                            {i.title}
                          </a>
                          <span class="faint">#{i.number}</span>
                        </div>
                        <div class="rm-track">
                          {i.start_date || i.due_date
                            ? bar(s, e, `issue ${i.state} ${point ? "point" : ""} ${lateI ? "late" : ""}`, point ? "" : `#${i.number}`, `${i.title}: ${i.start_date ?? "—"} → ${i.due_date ?? "—"}`, href)
                            : null}
                        </div>
                      </div>
                    );
                  })
                : null}
            </>
          );
        })}
        {!groups.length ? <EmptyState icon="roadmap" title="Nothing scheduled yet">
          <p class="muted">Create milestones with start and due dates, or give issues a schedule, to see them here.</p>
        </EmptyState> : null}
        {today >= start && today < end ? <div class="rm-today" style={`left:calc(var(--rm-label) + (100% - var(--rm-label)) * ${pct(today) / 100})`} title="Today"></div> : null}
      </div>
    </div>
  );
}

export function roadmapWindow(q: Record<string, string>) {
  const months = Math.min(24, Math.max(2, parseInt(q.months ?? "6", 10) || 6));
  let from = q.from;
  if (!from || !/^\d{4}-\d{2}$/.test(from)) {
    const now = new Date();
    // day 1: "one month before March 31" would otherwise be March 3
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    from = d.toISOString().slice(0, 7);
  }
  const shift = (n: number) => {
    const d = new Date(Date.UTC(+from!.slice(0, 4), +from!.slice(5, 7) - 1 + n, 1));
    return d.toISOString().slice(0, 7);
  };
  return { from, months, prev: shift(-Math.ceil(months / 2)), next: shift(Math.ceil(months / 2)) };
}

export function RoadmapControls({ base, w, compact }: { base: string; w: ReturnType<typeof roadmapWindow>; compact: boolean }) {
  const q = (o: Record<string, string>) => `${base}?${new URLSearchParams({ from: w.from, months: String(w.months), ...(compact ? { compact: "1" } : {}), ...o }).toString()}`;
  return (
    <div class="toolbar">
      <div class="btn-group">
        <a class="btn" href={q({ from: w.prev })}>
          ←
        </a>
        <a class="btn" href={`${base}?months=${w.months}`}>
          Today
        </a>
        <a class="btn" href={q({ from: w.next })}>
          →
        </a>
      </div>
      <div class="btn-group">
        {[3, 6, 12].map((m) => (
          <a class={`btn ${w.months === m ? "primary" : ""}`} href={q({ months: String(m) })}>
            {m === 12 ? "Year" : `${m} months`}
          </a>
        ))}
      </div>
      <a class="btn" href={compact ? q({ compact: "" }).replace("&compact=", "") : q({ compact: "1" })}>
        {compact ? "Show issues" : "Milestones only"}
      </a>
    </div>
  );
}

async function roadmapPage(v: RV) {
  const q = v.c.req.query();
  const w = roadmapWindow(q);
  const compact = q.compact === "1";
  const d = await S.roadmapData(v.c.env, [v.rc.repo.id]);
  const body = (
    <>
      <div class="row mb16">
        <h2 style="margin:0">Roadmap</h2>
        {v.canTriage ? (
          <a class="btn right" href={`${v.base}/milestones/new`}>
            <Icon name="milestone" /> New milestone
          </a>
        ) : null}
      </div>
      <RoadmapControls base={`${v.base}/roadmap`} w={w} compact={compact} />
      <Roadmap milestones={d.milestones} issues={d.issues} from={w.from} months={w.months} compact={compact} />
    </>
  );
  return RepoPage(v, "roadmap", "Roadmap", body, { wide: true });
}

// ------------------------------------------------------------------ milestones & labels
async function milestonesPage(v: RV) {
  const state = v.c.req.query("state") === "closed" ? "closed" : "open";
  const ms = await S.listMilestones(v.c.env, [v.rc.repo.id], state);
  const body = (
    <>
      <div class="toolbar">
        <div class="state-tabs row gap16">
          <a href="?state=open" class={state === "open" ? "on" : ""}>
            Open
          </a>
          <a href="?state=closed" class={state === "closed" ? "on" : ""}>
            Closed
          </a>
        </div>
        {v.canTriage ? (
          <a class="btn primary right" href={`${v.base}/milestones/new`}>
            New milestone
          </a>
        ) : null}
      </div>
      {!ms.length ? (
        <div class="box">
          <EmptyState icon="milestone" title={`No ${state} milestones`} />
        </div>
      ) : null}
      {ms.map((m) => {
        const total = (m.open_issues ?? 0) + (m.closed_issues ?? 0);
        const p = total ? Math.round(((m.closed_issues ?? 0) / total) * 100) : 0;
        return (
          <div class="ms-card">
            <div class="row">
              <a href={`${v.base}/milestones/${m.id}`}>
                <h3 style="margin:0">{m.title}</h3>
              </a>
              <span class="small muted">
                {m.start_date ? `${m.start_date} → ` : ""}
                {m.due_date ? `due ${m.due_date}` : "no due date"}
              </span>
              {v.canTriage ? (
                <span class="right row">
                  <a class="btn sm" href={`${v.base}/milestones/${m.id}/edit`}>
                    Edit
                  </a>
                  <form method="post" action={`${v.base}/milestones/${m.id}/state`}>
                    <input type="hidden" name="state" value={m.state === "open" ? "closed" : "open"} />
                    <button class="btn sm" type="submit">
                      {m.state === "open" ? "Close" : "Reopen"}
                    </button>
                  </form>
                  <form method="post" action={`${v.base}/milestones/${m.id}/delete`} data-confirm="Delete this milestone? Issues keep existing.">
                    <button class="btn sm danger" type="submit">
                      <Icon name="trash" />
                    </button>
                  </form>
                </span>
              ) : null}
            </div>
            {m.description ? <Markdown src={m.description} opts={{ repoBase: v.base }} compact /> : null}
            <div class="progress mt8">
              <i style={`width:${p}%`}></i>
            </div>
            <div class="small muted mt8">
              {p}% complete · {m.open_issues} open · {m.closed_issues} closed
            </div>
          </div>
        );
      })}
    </>
  );
  return RepoPage(v, "issues", "Milestones", body);
}

async function milestoneForm(v: RV, id?: number) {
  const m = id ? await S.getMilestone(v.c.env, v.rc.repo.id, id) : null;
  if (id && !m) throw new HttpError(404, "Milestone not found");
  const body = (
    <form method="post" action={id ? `${v.base}/milestones/${id}/edit` : `${v.base}/milestones/new`} class="wrap-narrow" style="padding:0">
      <h2>{id ? "Edit milestone" : "New milestone"}</h2>
      <div class="field">
        <label>Title</label>
        <input type="text" name="title" required value={m?.title ?? ""} />
      </div>
      <div class="row gap16">
        <div class="field">
          <label>Start date</label>
          <input type="date" name="start_date" value={m?.start_date ?? ""} />
        </div>
        <div class="field">
          <label>Due date</label>
          <input type="date" name="due_date" value={m?.due_date ?? ""} />
        </div>
      </div>
      <div class="field">
        <label>Description</label>
        <MarkdownEditor name="description" value={m?.description ?? ""} placeholder="What is this milestone about?" />
      </div>
      <button class="btn primary" type="submit">
        {id ? "Save changes" : "Create milestone"}
      </button>
    </form>
  );
  return RepoPage(v, "issues", id ? "Edit milestone" : "New milestone", body);
}

async function milestonePage(v: RV, id: number) {
  const m = await S.getMilestone(v.c.env, v.rc.repo.id, id);
  if (!m) throw new HttpError(404, "Milestone not found");
  const state = (v.c.req.query("state") as "open" | "closed") ?? "open";
  const { issues } = await S.listIssues(v.c.env, [v.rc.repo.id], { milestoneId: id, state, limit: 200, sort: "priority" });
  const total = (m.open_issues ?? 0) + (m.closed_issues ?? 0);
  const p = total ? Math.round(((m.closed_issues ?? 0) / total) * 100) : 0;
  const body = (
    <>
      <div class="row">
        <h1 style="font-weight:400">{m.title}</h1>
        <span class={`badge ${m.state}`}>{m.state}</span>
        <span class="right row">
          <a class="btn" href={`${v.base}/board?milestone=${id}`}>
            <Icon name="board" /> Board
          </a>
          {v.canTriage ? (
            <a class="btn primary" href={`${v.base}/issues/new?milestone=${id}`}>
              New issue
            </a>
          ) : null}
        </span>
      </div>
      <div class="small muted mb8">
        {m.start_date ? `${m.start_date} → ` : ""}
        {m.due_date ? `due ${m.due_date}` : "no due date"} · {p}% complete
      </div>
      <div class="progress mb16">
        <i style={`width:${p}%`}></i>
      </div>
      {m.description ? (
        <div class="mb16">
          <Markdown src={m.description} opts={{ repoBase: v.base }} compact />
        </div>
      ) : null}
      <div class="box">
        <div class="box-head state-tabs row gap16">
          <a href="?state=open" class={state === "open" ? "on" : ""}>
            {m.open_issues} Open
          </a>
          <a href="?state=closed" class={state === "closed" ? "on" : ""}>
            {m.closed_issues} Closed
          </a>
        </div>
        <div class="list">{issues.length ? issues.map((i) => <IssueRow i={i} base={v.base} />) : <EmptyState icon="issue" title="No issues" />}</div>
      </div>
    </>
  );
  return RepoPage(v, "issues", m.title, body);
}

async function labelsPage(v: RV) {
  const labels = await S.listLabels(v.c.env, v.rc.repo.id);
  const body = (
    <>
      {v.canTriage ? (
        <form method="post" action={`${v.base}/labels`} class="box mb16">
          <div class="box-body row wrap">
            <input type="text" name="name" placeholder="Label name" required />
            <input type="text" name="description" placeholder="Description (optional)" class="grow" />
            <input type="color" name="color" value="#5b4cf0" />
            <button class="btn primary" type="submit">
              Create label
            </button>
          </div>
        </form>
      ) : null}
      <div class="box list">
        <div class="box-head">
          <strong>{labels.length} labels</strong>
        </div>
        {labels.map((l) => (
          <div class="item" style="align-items:center">
            <div style="width:220px">
              <LabelPill name={l.name} color={l.color} />
            </div>
            <span class="grow muted small">{l.description}</span>
            <a class="small muted" href={`${v.base}/issues?label=${encodeURIComponent(l.name)}`}>
              {l.open_count} open issues
            </a>
            {v.canTriage ? (
              <>
                <details class="dropdown">
                  <summary class="btn sm">Edit</summary>
                  <div class="menu" style="padding:12px;width:320px">
                    <form method="post" action={`${v.base}/labels`} class="col">
                      <input type="hidden" name="id" value={l.id} />
                      <input type="text" name="name" value={l.name} required />
                      <input type="text" name="description" value={l.description} placeholder="Description" />
                      <input type="color" name="color" value={l.color} />
                      <button class="btn primary sm" type="submit">
                        Save
                      </button>
                    </form>
                  </div>
                </details>
                <form method="post" action={`${v.base}/labels/${l.id}/delete`} data-confirm={`Delete label ${l.name}?`}>
                  <button class="btn sm danger" type="submit">
                    <Icon name="trash" />
                  </button>
                </form>
              </>
            ) : null}
          </div>
        ))}
      </div>
    </>
  );
  return RepoPage(v, "issues", "Labels", body);
}

// ------------------------------------------------------------------ routes
export function registerIssueRoutes(app: Hono<AppEnv>, prefix: string, publicMode: boolean) {
  const R = `${prefix}/:owner/:repo`;
  app.get(`${R}/issues`, async (c) => issuesList(await repoView(c, publicMode)));
  app.get(`${R}/issues/:n{[0-9]+}`, async (c) => issuePage(await repoView(c, publicMode), parseInt(c.req.param("n"), 10)));
  app.get(`${R}/board`, async (c) => boardPage(await repoView(c, publicMode)));
  app.get(`${R}/roadmap`, async (c) => roadmapPage(await repoView(c, publicMode)));
  app.get(`${R}/milestones`, async (c) => milestonesPage(await repoView(c, publicMode)));
  app.get(`${R}/milestones/:id{[0-9]+}`, async (c) => milestonePage(await repoView(c, publicMode), parseInt(c.req.param("id"), 10)));
  app.get(`${R}/labels`, async (c) => labelsPage(await repoView(c, publicMode)));
  if (publicMode) return;

  app.get(`${R}/issues/new`, async (c) => {
    const v = await repoView(c, false);
    if (!v.user) throw new HttpError(401, "Sign in to open issues");
    return newIssuePage(v);
  });
  app.post(`${R}/issues/new`, async (c) => {
    const v = await repoView(c, false);
    if (!v.user) throw new HttpError(401, "Sign in to open issues");
    const f = await c.req.formData();
    const input: S.IssueInput = { title: String(f.get("title") ?? ""), body: String(f.get("body") ?? "") };
    if (v.canTriage) Object.assign(input, triageInput(f));
    const issue = await S.createIssue(c.env, v.rc.repo, v.user, input, waitUntil(c));
    if (f.get("back") === "board") return redirect(c, `${v.base}/board${f.get("milestone") ? "?milestone=" + f.get("milestone") : ""}`);
    return redirect(c, `${v.base}/issues/${issue.number}`);
  });
  app.post(`${R}/issues/:n{[0-9]+}/update`, async (c) => {
    const v = await repoView(c, false);
    const n = parseInt(c.req.param("n"), 10);
    const issue = await S.getIssue(c.env, v.rc.repo.id, n);
    if (!issue) throw new HttpError(404, "Issue not found");
    const isAuthor = v.user && v.user.id === issue.author_id;
    if (!v.canTriage && !isAuthor) throw new HttpError(403, "Not allowed");
    const f = await c.req.formData();
    const input: S.IssueInput = v.canTriage ? triageInput(f) : {};
    if (f.has("title")) input.title = String(f.get("title"));
    if (f.has("body")) input.body = String(f.get("body"));
    await S.updateIssue(c.env, v.rc.repo, v.user, n, input, waitUntil(c));
    return redirect(c, `${v.base}/issues/${n}`);
  });
  app.post(`${R}/issues/:n{[0-9]+}/comment`, async (c) => {
    const v = await repoView(c, false);
    if (!v.user) throw new HttpError(401, "Sign in to comment");
    const n = parseInt(c.req.param("n"), 10);
    const issue = await S.getIssue(c.env, v.rc.repo.id, n);
    if (!issue) throw new HttpError(404, "Issue not found");
    const f = await c.req.formData();
    const text = String(f.get("body") ?? "").trim();
    if (text) await S.addComment(c.env, v.rc.repo, v.user, "issue", issue, text, waitUntil(c));
    const may = v.canTriage || v.user.id === issue.author_id;
    if (may && f.get("close")) await S.updateIssue(c.env, v.rc.repo, v.user, n, { state: "closed", stateReason: String(f.get("close")) }, waitUntil(c));
    if (may && f.get("reopen")) await S.updateIssue(c.env, v.rc.repo, v.user, n, { state: "open" }, waitUntil(c));
    return redirect(c, `${v.base}/issues/${n}`);
  });
  app.post(`${R}/comments/:id{[0-9]+}/edit`, async (c) => {
    const v = await repoView(c, false);
    if (!v.user) throw new HttpError(401, "Sign in");
    const f = await c.req.formData();
    await S.editComment(c.env, v.user, v.rc.repo.id, parseInt(c.req.param("id"), 10), String(f.get("body") ?? ""), v.canAdmin);
    return c.redirect(c.req.header("referer") ?? v.base, 303);
  });
  app.post(`${R}/comments/:id{[0-9]+}/delete`, async (c) => {
    const v = await repoView(c, false);
    if (!v.user) throw new HttpError(401, "Sign in");
    await S.deleteComment(c.env, v.user, v.rc.repo.id, parseInt(c.req.param("id"), 10), v.canAdmin);
    return c.redirect(c.req.header("referer") ?? v.base, 303);
  });
  app.get(`${R}/milestones/new`, async (c) => milestoneForm(await repoView(c, false, "write")));
  app.get(`${R}/milestones/:id{[0-9]+}/edit`, async (c) => milestoneForm(await repoView(c, false, "write"), parseInt(c.req.param("id"), 10)));
  const msSubmit = async (c: C, id?: number) => {
    const v = await repoView(c, false, "write");
    const f = await c.req.formData();
    const cur = id ? await S.getMilestone(v.c.env, v.rc.repo.id, id) : null;
    try {
      const mid = await S.upsertMilestone(v.c.env, v.rc.repo.id, {
        id,
        title: String(f.get("title") ?? ""),
        description: String(f.get("description") ?? ""),
        startDate: String(f.get("start_date") ?? "") || null,
        dueDate: String(f.get("due_date") ?? "") || null,
        state: cur?.state ?? "open",
      });
      return redirect(v.c, `${v.base}/milestones/${mid}`);
    } catch (e) {
      return redirect(v.c, `${v.base}/milestones/${id ? id + "/edit" : "new"}`, { err: (e as Error).message });
    }
  };
  app.post(`${R}/milestones/new`, (c) => msSubmit(c as unknown as C));
  app.post(`${R}/milestones/:id{[0-9]+}/edit`, (c) => msSubmit(c as unknown as C, parseInt(c.req.param("id"), 10)));
  app.post(`${R}/milestones/:id{[0-9]+}/state`, async (c) => {
    const v = await repoView(c, false, "write");
    const id = parseInt(c.req.param("id"), 10);
    const m = await S.getMilestone(c.env, v.rc.repo.id, id);
    if (!m) throw new HttpError(404, "Milestone not found");
    const f = await c.req.formData();
    await S.upsertMilestone(c.env, v.rc.repo.id, { id, title: m.title, description: m.description, startDate: m.start_date, dueDate: m.due_date, state: f.get("state") === "closed" ? "closed" : "open" });
    return redirect(c, `${v.base}/milestones`);
  });
  app.post(`${R}/milestones/:id{[0-9]+}/delete`, async (c) => {
    const v = await repoView(c, false, "write");
    await S.deleteMilestone(c.env, v.rc.repo.id, parseInt(c.req.param("id"), 10));
    return redirect(c, `${v.base}/milestones`, { ok: "Milestone deleted" });
  });
  app.post(`${R}/labels`, async (c) => {
    const v = await repoView(c, false, "write");
    const f = await c.req.formData();
    try {
      await S.upsertLabel(c.env, v.rc.repo.id, { id: f.get("id") ? parseInt(String(f.get("id")), 10) : undefined, name: String(f.get("name") ?? ""), color: String(f.get("color") ?? ""), description: String(f.get("description") ?? "") });
    } catch (e) {
      return redirect(c, `${v.base}/labels`, { err: (e as Error).message });
    }
    return redirect(c, `${v.base}/labels`);
  });
  app.post(`${R}/labels/:id{[0-9]+}/delete`, async (c) => {
    const v = await repoView(c, false, "write");
    await S.deleteLabel(c.env, v.rc.repo.id, parseInt(c.req.param("id"), 10));
    return redirect(c, `${v.base}/labels`);
  });
}

export { Layout, Flash, flashFrom };
