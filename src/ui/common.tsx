/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
import type { C } from "../lib/ctx";
import { principal, loadRepo, type RepoCtx } from "../lib/ctx";
import type { User } from "../lib/db";
import { atLeast } from "../lib/auth";
import { repoStub, HttpError, mrHidden } from "../lib/services";
import { Layout, RepoHeader, Flash, Icon } from "./components";
import type { FileDiff } from "../git/ops";

export interface RV {
  c: C;
  user: User | null;
  rc: RepoCtx;
  base: string;
  publicMode: boolean;
  canWrite: boolean;
  canAdmin: boolean;
  canTriage: boolean;
}

export async function repoView(c: C, publicMode: boolean, min: "public" | "read" | "write" | "admin" = "public"): Promise<RV> {
  const owner = c.req.param("owner")!;
  const name = c.req.param("repo")!;
  const rc = await loadRepo(c, owner, name, min);
  if (publicMode && rc.repo.visibility !== "public") throw new HttpError(404, "Repository not found");
  const user = publicMode ? null : rc.p.user;
  const base = `${publicMode ? "/p" : ""}/${rc.repo.owner}/${rc.repo.name}`;
  const lvl = publicMode ? "public" : rc.level;
  if (publicMode) rc.hidden = (await import("../lib/auth")).hiddenPatterns(rc.repo, "public");
  return {
    c,
    user,
    rc,
    base,
    publicMode,
    canWrite: !publicMode && atLeast(lvl, "write") && !rc.repo.archived,
    canAdmin: !publicMode && atLeast(lvl, "admin"),
    canTriage: !publicMode && atLeast(lvl, "write"),
  };
}

export function flashFrom(c: C) {
  const ok = c.req.query("_ok");
  const err = c.req.query("_err");
  if (err) return { kind: "err" as const, text: err };
  if (ok) return { kind: "ok" as const, text: ok };
  return null;
}

export function redirect(c: C, url: string, flash?: { ok?: string; err?: string }) {
  if (flash) {
    const u = new URL(url, "http://x");
    if (flash.ok) u.searchParams.set("_ok", flash.ok);
    if (flash.err) u.searchParams.set("_err", flash.err);
    url = u.pathname + u.search + u.hash;
  }
  return c.redirect(url, 303);
}

export async function counts(v: RV) {
  const r = await v.c.env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM issues WHERE repo_id = ? AND state = 'open') AS issues, (SELECT COUNT(*) FROM merge_requests WHERE repo_id = ? AND state = 'open') AS mrs",
  )
    .bind(v.rc.repo.id, v.rc.repo.id)
    .first<{ issues: number; mrs: number }>();
  const res = r ?? { issues: 0, mrs: 0 };
  if (v.rc.hidden.length) {
    const open = await v.c.env.DB.prepare("SELECT source_branch, target_branch FROM merge_requests WHERE repo_id = ? AND state = 'open'").bind(v.rc.repo.id).all<{ source_branch: string; target_branch: string }>();
    res.mrs = open.results.filter((m) => !mrHidden(m, v.rc.hidden)).length;
  }
  return res;
}

export async function RepoPage(v: RV, tab: string, title: string, body: Child, opts: { wide?: boolean } = {}) {
  const cnt = await counts(v);
  return v.c.html(
    <Layout title={`${title} · ${v.rc.repo.owner}/${v.rc.repo.name}`} user={v.user} publicMode={v.publicMode}>
      <RepoHeader repo={v.rc.repo} base={v.base} tab={tab} canAdmin={v.canAdmin} publicMode={v.publicMode} counts={cnt} />
      <main class={opts.wide ? "wrap-page" : "wrap-page"} style={opts.wide ? "max-width:1600px" : ""}>
        <Flash msg={flashFrom(v.c)} />
        {body}
      </main>
    </Layout>,
  );
}

export async function getRefs(v: RV) {
  return repoStub(v.c.env, v.rc.repo).rpcRefs(v.rc.hidden);
}

/** Split "<ref>/<path>" where ref may contain slashes. */
export async function splitRefPath(v: RV, rest: string): Promise<{ ref: string; path: string; oid: string } | null> {
  const parts = rest
    .split("/")
    .filter((x) => x !== "")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  if (!parts.length) return null;
  const refs = await getRefs(v);
  const names = new Set([...refs.branches.map((b) => b.name), ...refs.tags.map((t) => t.name)]);
  let ref: string | null = null;
  let i = parts.length;
  for (; i > 0; i--) {
    const cand = parts.slice(0, i).join("/");
    if (names.has(cand)) {
      ref = cand;
      break;
    }
  }
  if (!ref) {
    ref = parts[0];
    i = 1;
  }
  const oid = await repoStub(v.c.env, v.rc.repo).rpcResolve(ref, v.rc.hidden);
  if (!oid) return null;
  return { ref, path: parts.slice(i).join("/"), oid };
}

export function pathAfter(c: C, marker: string): string {
  const p = c.req.path;
  // after /owner/repo: a repository may itself be called "tree" or "raw"
  const idx = p.indexOf(marker, p.split("/").slice(0, 3).join("/").length);
  return idx < 0 ? "" : p.slice(idx + marker.length);
}

export function encPath(p: string) {
  return p
    .split("/")
    .map((x) => encodeURIComponent(x))
    .join("/");
}

export function shortSha(oid: string) {
  return oid.slice(0, 8);
}

export async function userOf(c: C) {
  return (await principal(c)).user;
}

// ------------------------------------------------------------------ diff rendering
export interface InlineComment {
  id: number;
  path: string | null;
  line: number | null;
  side: string | null;
  body: string;
  author_name?: string;
  created_at: number;
}

function DiffStat({ add, del }: { add: number; del: number }) {
  const total = add + del;
  const boxes = 5;
  const a = total ? Math.round((add / total) * boxes) : 0;
  const d = total ? Math.min(boxes - a, Math.round((del / total) * boxes)) : 0;
  return (
    <span class="diffstat" title={`${add} additions, ${del} deletions`}>
      {Array.from({ length: boxes }, (_, i) => (
        <i class={i < a ? "a" : i < a + d ? "d" : ""} />
      ))}
    </span>
  );
}

export function DiffSummary({ files, additions, deletions }: { files: FileDiff[]; additions: number; deletions: number }) {
  return (
    <div class="row mb16 small">
      <span>
        Showing <strong>{files.length} changed file{files.length === 1 ? "" : "s"}</strong> with <span class="add-n">{additions} additions</span> and <span class="del-n">{deletions} deletions</span>
      </span>
    </div>
  );
}

export function DiffView({ files, commentable, comments, mdOpts }: { files: FileDiff[]; commentable?: boolean; comments?: InlineComment[]; mdOpts?: { repoBase: string } }) {
  return (
    <div>
      {files.map((f, idx) => {
        const fileComments = (comments ?? []).filter((c) => c.path === f.path);
        return (
          <div class="diff-file" id={`diff-${idx}`}>
            <div class="dh">
              <span class="stat nowrap">
                <span class="add-n">+{f.additions}</span> <span class="del-n">−{f.deletions}</span> <DiffStat add={f.additions} del={f.deletions} />
              </span>
              <span class="ellipsis grow">
                {f.oldPath ? (
                  <>
                    {f.oldPath} → {f.path}
                  </>
                ) : (
                  f.path
                )}
              </span>
              <span class="badge">{f.status}</span>
              {f.oldMode && f.newMode && f.oldMode !== f.newMode ? <span class="badge">mode {f.oldMode} → {f.newMode}</span> : null}
            </div>
            {f.binary ? (
              <div class="empty small">Binary file not shown</div>
            ) : f.collapsed ? (
              <div class="empty small">{f.collapsed}</div>
            ) : !f.hunks.length ? (
              <div class="empty small">{f.status === "renamed" ? "File renamed without changes" : "No textual changes"}</div>
            ) : (
              <table class="diff" data-path={f.path}>
                {f.hunks.map((h) => (
                  <>
                    <tr class="hunk">
                      <td class="n"></td>
                      <td class="n"></td>
                      {commentable ? <td class="act"></td> : null}
                      <td class="c">{h.header}</td>
                    </tr>
                    {h.lines.map((l) => {
                      const ln = l.t === "-" ? l.o : l.n;
                      const side = l.t === "-" ? "old" : "new";
                      const here = fileComments.filter((c) => c.line === ln && (c.side ?? "new") === side);
                      return (
                        <>
                          <tr class={l.t === "+" ? "add" : l.t === "-" ? "del" : ""}>
                            <td class="n">{l.o ?? ""}</td>
                            <td class="n">{l.n ?? ""}</td>
                            {commentable ? (
                              <td class="act">
                                <button type="button" class="addc" data-line={ln} data-side={side} title="Comment on this line">
                                  +
                                </button>
                              </td>
                            ) : null}
                            <td class="c">
                              <span class="mk">{l.t === " " ? " " : l.t}</span>
                              {l.s}
                            </td>
                          </tr>
                          {here.length ? (
                            <tr class="inline">
                              <td colspan={commentable ? 4 : 3}>
                                {here.map((cm) => (
                                  <div class="inline-comment">
                                    <div class="small muted mb8">
                                      <strong>{cm.author_name ?? "ghost"}</strong> commented
                                    </div>
                                    <InlineMd src={cm.body} opts={mdOpts} />
                                  </div>
                                ))}
                              </td>
                            </tr>
                          ) : null}
                        </>
                      );
                    })}
                  </>
                ))}
              </table>
            )}
          </div>
        );
      })}
    </div>
  );
}

import { Markdown } from "./components";
function InlineMd({ src, opts }: { src: string; opts?: { repoBase: string } }) {
  return <Markdown src={src} opts={opts} compact />;
}

export function EmptyState({ icon, title, children }: { icon: string; title: string; children?: Child }) {
  return (
    <div class="empty">
      <Icon name={icon} />
      <h3>{title}</h3>
      {children}
    </div>
  );
}
