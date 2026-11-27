/** @jsxImportSource hono/jsx */
import type { Hono } from "hono";
import type { AppEnv } from "../lib/ctx";
import { waitUntil } from "../lib/ctx";
import * as S from "../lib/services";
import { HttpError, repoStub } from "../lib/services";
import type { MergeRequest } from "../lib/db";
import { Icon, Time, Markdown, Avatar, MarkdownEditor } from "./components";
import { type RV, repoView, RepoPage, redirect, EmptyState, getRefs, DiffView, DiffSummary, shortSha, encPath } from "./common";
import { Timeline } from "./issues";

export function MrRow({ m, base, repoLabel }: { m: MergeRequest & { repo_owner?: string; repo_name?: string }; base: string; repoLabel?: boolean }) {
  const href = repoLabel ? `/${m.repo_owner}/${m.repo_name}/merge_requests/${m.number}` : `${base}/merge_requests/${m.number}`;
  return (
    <div class="item issue-row">
      <Icon name={m.state === "merged" ? "merge" : "mr"} class={`state-icon ${m.state === "open" ? "open" : m.state === "merged" ? "merged" : "mrclosed"}`} />
      <div class="grow">
        <div class="row wrap" style="gap:6px">
          {repoLabel ? (
            <a class="muted" href={`/${m.repo_owner}/${m.repo_name}`}>
              {m.repo_owner}/{m.repo_name}
            </a>
          ) : null}
          <a class="title" href={href}>
            {m.title}
          </a>
          {m.draft ? <span class="badge draft">Draft</span> : null}
        </div>
        <div class="meta">
          !{m.number} {m.state === "merged" ? "merged" : m.state === "closed" ? "closed" : "opened"} <Time ts={m.state === "merged" ? m.merged_at : m.state === "closed" ? m.closed_at : m.created_at} /> by {m.author_name ?? "ghost"} ·{" "}
          <code>
            {m.source_branch} → {m.target_branch}
          </code>
        </div>
      </div>
      {m.comment_count ? (
        <span class="small muted">
          <Icon name="comment" /> {m.comment_count}
        </span>
      ) : null}
    </div>
  );
}

async function mrList(v: RV) {
  const state = (v.c.req.query("state") as "open" | "merged" | "closed" | "all") ?? "open";
  const { mrs, counts } = await S.listMRs(v.c.env, v.rc.repo.id, state, 100, 0, v.rc.hidden);
  const body = (
    <>
      <div class="filters">
        <div class="state-tabs row gap16">
          {(["open", "merged", "closed", "all"] as const).map((s) => (
            <a href={`?state=${s}`} class={state === s ? "on" : ""}>
              {s[0].toUpperCase() + s.slice(1)} {s !== "all" ? <span class="counter">{counts[s] ?? 0}</span> : null}
            </a>
          ))}
        </div>
        {v.canWrite ? (
          <a class="btn primary right" href={`${v.base}/merge_requests/new`}>
            New merge request
          </a>
        ) : null}
      </div>
      <div class="box list">{mrs.length ? mrs.map((m) => <MrRow m={m} base={v.base} />) : <EmptyState icon="mr" title={`No ${state === "all" ? "" : state} merge requests`}><p class="muted small">Push a branch with <code>git push -o mr.create</code> to open one from the command line.</p></EmptyState>}</div>
    </>
  );
  return RepoPage(v, "mrs", "Merge requests", body);
}

async function newMrPage(v: RV) {
  const refs = await getRefs(v);
  const source = v.c.req.query("source") ?? "";
  const target = v.c.req.query("target") ?? v.rc.repo.default_branch;
  const stub = repoStub(v.c.env, v.rc.repo);
  const so = source ? await stub.rpcResolve("refs/heads/" + source, v.rc.hidden) : null;
  const to = await stub.rpcResolve("refs/heads/" + target, v.rc.hidden);
  let cmp = null;
  let diff = null;
  if (so && to) {
    cmp = await stub.rpcCompare(to, so);
    diff = await stub.rpcDiff(cmp.mergeBase, so, { maxBytes: 1_000_000 });
  }
  const defTitle = cmp && cmp.commits.length === 1 ? cmp.commits[0].summary : source.replace(/[-_/]+/g, " ").replace(/^\w/, (x) => x.toUpperCase());
  const body = (
    <>
      <h2>New merge request</h2>
      <form method="get" class="row wrap mb16" data-autosubmit>
        <Icon name="mr" />
        <span class="small muted">source</span>
        <select name="source">
          <option value="">choose a branch…</option>
          {refs.branches.map((b) => (
            <option selected={b.name === source}>{b.name}</option>
          ))}
        </select>
        <span>→</span>
        <span class="small muted">target</span>
        <select name="target">
          {refs.branches.map((b) => (
            <option selected={b.name === target}>{b.name}</option>
          ))}
        </select>
      </form>
      {!so ? (
        <div class="box">
          <EmptyState icon="mr" title="Choose a source branch" />
        </div>
      ) : cmp && cmp.ahead === 0 ? (
        <div class="flash info">
          <code>{source}</code> has no commits that aren't in <code>{target}</code>.
        </div>
      ) : (
        <>
          <form method="post" action={`${v.base}/merge_requests/new`} class="box mb16">
            <input type="hidden" name="source" value={source} />
            <input type="hidden" name="target" value={target} />
            <div class="box-body">
              <div class="field">
                <input type="text" name="title" value={defTitle} required style="width:100%;font-size:16px;padding:8px 12px" />
              </div>
              <MarkdownEditor name="body" placeholder="Describe your changes. Use 'Closes #12' to close issues when merged." value={cmp && cmp.commits.length === 1 ? "" : cmp?.commits.map((c) => `- ${c.summary}`).join("\n")} />
              <div class="row mt16">
                <label class="check" style="margin:0">
                  <input type="checkbox" name="draft" value="1" /> Mark as draft
                </label>
                <button class="btn green right" type="submit">
                  Create merge request
                </button>
              </div>
            </div>
          </form>
          <h3>
            {cmp!.ahead} commit{cmp!.ahead === 1 ? "" : "s"}
          </h3>
          <div class="box list mb16">
            {cmp!.commits.map((c) => (
              <div class="item">
                <Avatar name={c.author.name} size="sm" />
                <a class="grow commit-title" href={`${v.base}/commit/${c.oid}`}>
                  {c.summary}
                </a>
                <a class="sha" href={`${v.base}/commit/${c.oid}`}>
                  {shortSha(c.oid)}
                </a>
              </div>
            ))}
          </div>
          {diff ? (
            <>
              <DiffSummary files={diff.files} additions={diff.additions} deletions={diff.deletions} />
              <DiffView files={diff.files} />
            </>
          ) : null}
        </>
      )}
    </>
  );
  return RepoPage(v, "mrs", "New merge request", body);
}

async function mrPage(v: RV, number: number) {
  const mr = await S.getMR(v.c.env, v.rc.repo.id, number);
  if (!mr || S.mrHidden(mr, v.rc.hidden) || (v.rc.hidden.length && S.mrHidden({ source_branch: mr.target_branch }, v.rc.hidden))) throw new HttpError(404, "Merge request not found");
  const tab = v.c.req.query("tab") ?? "conversation";
  const stub = repoStub(v.c.env, v.rc.repo);
  const src = await stub.rpcResolve("refs/heads/" + mr.source_branch, v.rc.hidden);
  const tgt = await stub.rpcResolve("refs/heads/" + mr.target_branch, v.rc.hidden);
  const head = src ?? mr.head_oid;
  const comments = await S.listComments(v.c.env, "mr", mr.id);
  let cmp = null;
  if (head && tgt && (src || mr.state !== "open")) {
    try {
      cmp = await stub.rpcCompare(tgt, head);
    } catch {}
  }
  if (mr.state === "merged" && mr.merge_commit && mr.head_oid) {
    try {
      const mc = await stub.rpcCommit(mr.merge_commit);
      if (mc.parents[0] && mc.parents[0] !== mr.head_oid) cmp = await stub.rpcCompare(mc.parents[0], mr.head_oid);
    } catch {}
  }
  const tabs = (
    <nav class="subtabs">
      <a href="?tab=conversation" class={tab === "conversation" ? "on" : ""}>
        <Icon name="comment" /> Conversation <span class="counter">{comments.filter((c) => c.kind === "comment").length}</span>
      </a>
      <a href="?tab=commits" class={tab === "commits" ? "on" : ""}>
        <Icon name="commit" /> Commits <span class="counter">{cmp?.ahead ?? 0}</span>
      </a>
      <a href="?tab=changes" class={tab === "changes" ? "on" : ""}>
        <Icon name="file" /> Changes
      </a>
    </nav>
  );
  let content;
  if (tab === "commits") {
    content = (
      <div class="box list">
        {cmp?.commits.length ? (
          cmp.commits.map((c) => (
            <div class="item">
              <Avatar name={c.author.name} size="sm" />
              <a class="grow commit-title" href={`${v.base}/commit/${c.oid}`}>
                {c.summary}
              </a>
              <span class="small muted">{c.author.name}</span>
              <a class="sha" href={`${v.base}/commit/${c.oid}`}>
                {shortSha(c.oid)}
              </a>
            </div>
          ))
        ) : (
          <EmptyState icon="commit" title={mr.state === "merged" ? "All commits have been merged" : "No commits"} />
        )}
      </div>
    );
  } else if (tab === "changes") {
    let diff = null;
    if (mr.state === "merged" && mr.merge_commit) {
      const mc = await stub.rpcCommit(mr.merge_commit);
      diff = await stub.rpcDiff(mc.parents[0] ?? null, mr.merge_commit, { maxBytes: 1_500_000 });
    } else if (head && cmp) diff = await stub.rpcDiff(cmp.mergeBase, head, { maxBytes: 1_500_000 });
    const inline = comments.filter((c) => c.kind === "comment" && c.path);
    content = diff ? (
      <div data-mr-comments={v.user ? `${v.base}/merge_requests/${number}/comment` : ""}>
        <DiffSummary files={diff.files} additions={diff.additions} deletions={diff.deletions} />
        <DiffView files={diff.files} commentable={!!v.user && mr.state === "open"} comments={inline} mdOpts={{ repoBase: v.base }} />
      </div>
    ) : (
      <div class="box">
        <EmptyState icon="file" title="No changes to show" />
      </div>
    );
  } else {
    let check = null;
    if (mr.state === "open" && src && tgt) check = await stub.rpcMergeCheck(tgt, src);
    content = (
      <div class="layout-issue" style="margin-top:0">
        <div class="timeline">
          <div class="tl-comment">
            <Avatar name={mr.author_name} size="md" />
            <div class="cbox">
              <div class="chead">
                <strong>{mr.author_name ?? "ghost"}</strong> <span class="muted">opened <Time ts={mr.created_at} /></span>
                {v.canWrite ? (
                  <button class="btn sm ghost right" type="button" data-toggle="#body-edit">
                    <Icon name="pencil" />
                  </button>
                ) : null}
              </div>
              <div class="cbody">
                {mr.body ? <Markdown src={mr.body} opts={{ repoBase: v.base }} compact /> : <em class="muted">No description provided.</em>}
                {v.canWrite ? (
                  <form id="body-edit" method="post" action={`${v.base}/merge_requests/${number}/update`} style="display:none" class="mt8">
                    <MarkdownEditor name="body" value={mr.body} />
                    <button class="btn primary sm mt8" type="submit">
                      Update
                    </button>
                  </form>
                ) : null}
              </div>
            </div>
          </div>
          <Timeline items={comments} base={v.base} user={v.user} canAdmin={v.canAdmin} kind="mr" />
          <MergeBox v={v} mr={mr} check={check} srcExists={!!src} ahead={cmp?.ahead ?? 0} />
          {v.user ? (
            <form method="post" action={`${v.base}/merge_requests/${number}/comment`} class="tl-comment">
              <Avatar name={v.user.username} size="md" />
              <div class="grow">
                <MarkdownEditor name="body" />
                <div class="row mt8" style="justify-content:flex-end">
                  {v.canWrite && mr.state !== "merged" ? (
                    mr.state === "open" ? (
                      <button class="btn" name="close" value="1" type="submit">
                        Close merge request
                      </button>
                    ) : (
                      <button class="btn" name="reopen" value="1" type="submit">
                        Reopen
                      </button>
                    )
                  ) : null}
                  <button class="btn green" type="submit">
                    Comment
                  </button>
                </div>
              </div>
            </form>
          ) : null}
        </div>
        <aside>
          <div class="side-sect">
            <h4>Branches</h4>
            <div class="mono small">
              <a href={`${v.base}/tree/${encPath(mr.source_branch)}`}>{mr.source_branch}</a> → <a href={`${v.base}/tree/${encPath(mr.target_branch)}`}>{mr.target_branch}</a>
            </div>
          </div>
          {v.canWrite && mr.state === "open" ? (
            <form class="side-sect" method="post" action={`${v.base}/merge_requests/${number}/update`} data-autosubmit>
              <h4>Target branch</h4>
              <select name="target">
                {(await getRefs(v)).branches
                  .filter((b) => b.name !== mr.source_branch)
                  .map((b) => (
                    <option selected={b.name === mr.target_branch}>{b.name}</option>
                  ))}
              </select>
            </form>
          ) : null}
          {v.canWrite && mr.state === "open" ? (
            <form class="side-sect" method="post" action={`${v.base}/merge_requests/${number}/update`}>
              <h4>Draft</h4>
              <input type="hidden" name="draft" value={mr.draft ? "0" : "1"} />
              <button class="btn sm" type="submit">
                {mr.draft ? "Mark as ready" : "Convert to draft"}
              </button>
            </form>
          ) : null}
          <div class="side-sect">
            <h4>Checkout locally</h4>
            <pre class="secret small" style="user-select:text;white-space:pre-wrap">{`git fetch origin ${mr.source_branch}\ngit switch ${mr.source_branch}`}</pre>
          </div>
        </aside>
      </div>
    );
  }
  const stateBadge = mr.state === "merged" ? <span class="badge merged"><Icon name="merge" /> Merged</span> : mr.state === "closed" ? <span class="badge mr-closed"><Icon name="mr" /> Closed</span> : mr.draft ? <span class="badge draft"><Icon name="mr" /> Draft</span> : <span class="badge open"><Icon name="mr" /> Open</span>;
  const body = (
    <>
      <div class="issue-head">
        <div class="row">
          <h1 class="grow">
            {mr.title} <span class="num">!{mr.number}</span>
          </h1>
          {v.canWrite ? (
            <button class="btn sm" type="button" data-toggle="#title-edit">
              Edit
            </button>
          ) : null}
        </div>
        {v.canWrite ? (
          <form id="title-edit" method="post" action={`${v.base}/merge_requests/${number}/update`} style="display:none" class="row mb8">
            <input type="text" name="title" value={mr.title} class="grow" />
            <button class="btn" type="submit">
              Save
            </button>
          </form>
        ) : null}
        <div class="row small muted mb16">
          {stateBadge}
          <span>
            <strong>{mr.author_name ?? "ghost"}</strong> wants to merge {cmp?.ahead ?? ""} commit{cmp?.ahead === 1 ? "" : "s"} into <code>{mr.target_branch}</code> from <code>{mr.source_branch}</code>
          </span>
        </div>
      </div>
      {tabs}
      {content}
    </>
  );
  return RepoPage(v, "mrs", `${mr.title} !${mr.number}`, body);
}

function MergeBox({ v, mr, check, srcExists, ahead }: { v: RV; mr: MergeRequest; check: { upToDate: boolean; fastForward: boolean; conflicts: string[]; canMerge: boolean } | null; srcExists: boolean; ahead: number }) {
  if (mr.state === "merged")
    return (
      <div class="mergebox">
        <div class="mb-row">
          <span class="mb-icon merged">
            <Icon name="merge" />
          </span>
          <div>
            <strong>Merged</strong> by {mr.merged_by_name ?? "someone"} <Time ts={mr.merged_at} />
            {mr.merge_commit ? (
              <div class="small muted">
                Merge commit <a class="sha" href={`${v.base}/commit/${mr.merge_commit}`}>{shortSha(mr.merge_commit)}</a>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  if (mr.state === "closed")
    return (
      <div class="mergebox">
        <div class="mb-row">
          <span class="mb-icon bad">
            <Icon name="x" />
          </span>
          <strong>Closed without merging</strong>
        </div>
      </div>
    );
  if (!srcExists)
    return (
      <div class="mergebox">
        <div class="mb-row">
          <span class="mb-icon bad">
            <Icon name="alert" />
          </span>
          <strong>The source branch no longer exists</strong>
        </div>
      </div>
    );
  const ok = check?.canMerge && !mr.draft && ahead > 0;
  return (
    <div class="mergebox">
      <div class="mb-row">
        <span class={`mb-icon ${check?.conflicts.length ? "bad" : ok ? "ok" : "warn"}`}>
          <Icon name={check?.conflicts.length ? "alert" : ok ? "check" : "alert"} />
        </span>
        <div class="grow">
          {check?.upToDate || ahead === 0 ? (
            <strong>Nothing to merge — the target already contains these commits</strong>
          ) : check?.conflicts.length ? (
            <>
              <strong>This branch has conflicts that must be resolved</strong>
              <div class="small muted">Resolve locally (merge or rebase {mr.target_branch}) and push. Conflicting files:</div>
              <ul class="small mono">{check.conflicts.slice(0, 20).map((f) => <li>{f}</li>)}</ul>
            </>
          ) : mr.draft ? (
            <strong>This merge request is still a draft</strong>
          ) : (
            <>
              <strong>Ready to merge</strong>
              <div class="small muted">{check?.fastForward ? "Can be fast-forwarded." : "No conflicts with the target branch."}</div>
            </>
          )}
        </div>
      </div>
      {v.canWrite && ok ? (
        <form class="mb-row" method="post" action={`${v.base}/merge_requests/${mr.number}/merge`} style="flex-wrap:wrap">
          <select name="method">
            <option value="merge">Create a merge commit</option>
            <option value="squash">Squash and merge</option>
            {check?.fastForward ? <option value="ff">Fast-forward</option> : null}
          </select>
          <label class="check" style="margin:0">
            <input type="checkbox" name="delete_branch" value="1" checked /> Delete source branch
          </label>
          <button class="btn green right" type="submit">
            <Icon name="merge" /> Merge
          </button>
        </form>
      ) : null}
    </div>
  );
}

export function registerMrRoutes(app: Hono<AppEnv>, prefix: string, publicMode: boolean) {
  const R = `${prefix}/:owner/:repo`;
  app.get(`${R}/merge_requests`, async (c) => mrList(await repoView(c, publicMode)));
  app.get(`${R}/merge_requests/:n{[0-9]+}`, async (c) => mrPage(await repoView(c, publicMode), parseInt(c.req.param("n"), 10)));
  if (publicMode) return;
  app.get(`${R}/merge_requests/new`, async (c) => newMrPage(await repoView(c, false, "write")));
  app.post(`${R}/merge_requests/new`, async (c) => {
    const v = await repoView(c, false, "write");
    const f = await c.req.formData();
    try {
      const mr = await S.createMR(c.env, v.rc.repo, v.user, { title: String(f.get("title") ?? ""), body: String(f.get("body") ?? ""), source: String(f.get("source") ?? ""), target: String(f.get("target") ?? ""), draft: f.get("draft") === "1" }, v.rc.hidden, waitUntil(c));
      return redirect(c, `${v.base}/merge_requests/${mr.number}`);
    } catch (e) {
      return redirect(c, `${v.base}/merge_requests/new?source=${encodeURIComponent(String(f.get("source") ?? ""))}&target=${encodeURIComponent(String(f.get("target") ?? ""))}`, { err: (e as Error).message });
    }
  });
  app.post(`${R}/merge_requests/:n{[0-9]+}/update`, async (c) => {
    const v = await repoView(c, false, "write");
    const n = parseInt(c.req.param("n"), 10);
    const f = await c.req.formData();
    await S.updateMR(c.env, v.rc.repo, v.user, n, { title: f.has("title") ? String(f.get("title")) : undefined, body: f.has("body") ? String(f.get("body")) : undefined, draft: f.has("draft") ? f.get("draft") === "1" : undefined, target: f.has("target") ? String(f.get("target")) : undefined }, waitUntil(c));
    return redirect(c, `${v.base}/merge_requests/${n}`);
  });
  app.post(`${R}/merge_requests/:n{[0-9]+}/comment`, async (c) => {
    const v = await repoView(c, false, "read");
    if (!v.user) throw new HttpError(401, "Sign in");
    const n = parseInt(c.req.param("n"), 10);
    const mr = await S.getMR(c.env, v.rc.repo.id, n);
    if (!mr) throw new HttpError(404, "Merge request not found");
    const f = await c.req.formData();
    const text = String(f.get("body") ?? "").trim();
    const path = f.get("path") ? String(f.get("path")) : null;
    const line = f.get("line") ? parseInt(String(f.get("line")), 10) : null;
    if (text) await S.addComment(c.env, v.rc.repo, v.user, "mr", mr, text, waitUntil(c), path && line ? { path, line, side: f.get("side") === "old" ? "old" : "new", commit: mr.head_oid ?? undefined } : undefined);
    if (v.canWrite && f.get("close")) await S.updateMR(c.env, v.rc.repo, v.user, n, { state: "closed" }, waitUntil(c));
    if (v.canWrite && f.get("reopen")) await S.updateMR(c.env, v.rc.repo, v.user, n, { state: "open" }, waitUntil(c));
    return redirect(c, `${v.base}/merge_requests/${n}${path ? "?tab=changes" : ""}`);
  });
  app.post(`${R}/merge_requests/:n{[0-9]+}/merge`, async (c) => {
    const v = await repoView(c, false, "write");
    const n = parseInt(c.req.param("n"), 10);
    const f = await c.req.formData();
    try {
      await S.mergeMR(c.env, v.rc.repo, v.user!, n, { method: (String(f.get("method") ?? "merge") as "merge"), deleteBranch: f.get("delete_branch") === "1" }, waitUntil(c));
      return redirect(c, `${v.base}/merge_requests/${n}`, { ok: "Merged" });
    } catch (e) {
      return redirect(c, `${v.base}/merge_requests/${n}`, { err: (e as Error).message });
    }
  });
}
