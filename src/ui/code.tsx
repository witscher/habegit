/** @jsxImportSource hono/jsx */
import type { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import { waitUntil } from "../lib/ctx";
import { repoStub, HttpError, personFor, emit, assertDirectCommit } from "../lib/services";
import { parseJsonArray, getBranchRules } from "../lib/db";
import { parseLfsPointer, serveLfs } from "../lib/lfs";
import { matchesAny } from "../git/util";
import { Icon, Time, Markdown, Avatar, timeAgo } from "./components";
import { PromptCard, repoPrompts, emptyRepoPrompt } from "./prompts";
import { type RV, repoView, RepoPage, getRefs, splitRefPath, pathAfter, encPath, shortSha, DiffView, DiffSummary, redirect, EmptyState } from "./common";

function humanSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const LANG: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", json: "json", md: "markdown", py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", php: "php", sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", html: "xml", xml: "xml", svg: "xml", css: "css", scss: "scss", sql: "sql", dockerfile: "dockerfile", makefile: "makefile", lua: "lua", r: "r", pl: "perl", ex: "elixir", exs: "elixir", erl: "erlang", hs: "haskell", scala: "scala", dart: "dart", vue: "xml", graphql: "graphql", tf: "ini", proto: "protobuf", diff: "diff", patch: "diff",
};
function langFor(path: string) {
  const name = path.split("/").pop()!.toLowerCase();
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  return LANG[name.split(".").pop() ?? ""] ?? "";
}
const IMG = /\.(png|jpe?g|gif|webp|avif|ico|bmp)$/i;

function cloneUrls(v: RV) {
  const env = v.c.env;
  return { https: `${env.PUBLIC_URL}/git/${v.rc.repo.owner}/${v.rc.repo.name}.git` };
}

function CloneMenu({ v, ref }: { v: RV; ref: string }) {
  const u = cloneUrls(v);
  return (
    <details class="dropdown clone">
      <summary class="btn primary">
        <Icon name="code" /> Clone <Icon name="chevron" />
      </summary>
      <div class="menu clone-panel">
        <div class="mh" style="padding:0 0 6px">Clone with HTTPS</div>
        <div class="copy-row">
          <input type="text" readonly value={u.https} />
          <button class="btn" type="button" data-copy={u.https} title="Copy">
            <Icon name="copy" />
          </button>
        </div>
        <p class="small muted mt8">
          {v.rc.repo.visibility === "public" ? "Anonymous clone works for public branches. " : ""}Authenticate with any username and a <a href="/settings/tokens">personal access token</a> as password.
        </p>
        {v.rc.repo.visibility === "public" && parseJsonArray(v.rc.repo.private_branches).length && v.canTriage ? (
          <p class="small muted">
            This public repository has private branches. git only sends credentials when challenged, so to see them run once: <code>git config --global http.{new URL(v.c.env.PUBLIC_URL).origin}/.proactiveAuth basic</code> (git ≥ 2.46).
          </p>
        ) : null}
        <hr />
        <a href={`${v.base}/archive/${encPath(ref)}.tar.gz`} style="padding:6px 0">
          <Icon name="download" /> Download tar.gz
        </a>
      </div>
    </details>
  );
}

function RefSelector({ v, current, kind, pathSuffix }: { v: RV; current: string; kind: "tree" | "commits" | "blob"; pathSuffix?: string }) {
  return (
    <details class="dropdown" data-ref-selector>
      <summary class="btn">
        <Icon name="branch" /> <span class="ellipsis" style="max-width:200px">{current.length === 40 ? shortSha(current) : current}</span> <Icon name="chevron" />
      </summary>
      <div class="menu left" data-ref-menu data-base={v.base} data-kind={kind} data-path={pathSuffix ?? ""} data-current={current}>
        <div class="filter">
          <input type="search" placeholder="Filter branches/tags" data-ref-filter />
        </div>
        <div data-ref-list>
          <div class="mh">Loading…</div>
        </div>
      </div>
    </details>
  );
}

function Crumbs({ v, ref, path, kind }: { v: RV; ref: string; path: string; kind: string }) {
  const parts = path.split("/").filter(Boolean);
  return (
    <div class="crumbs">
      <a href={`${v.base}/tree/${encPath(ref)}`}>{v.rc.repo.name}</a>
      {parts.map((p, i) => (
        <>
          <span class="sep">/</span>
          {i === parts.length - 1 && kind === "blob" ? <strong>{p}</strong> : <a href={`${v.base}/tree/${encPath(ref)}/${encPath(parts.slice(0, i + 1).join("/"))}`}>{p}</a>}
        </>
      ))}
    </div>
  );
}

async function LastCommit({ v, oid, path }: { v: RV; oid: string; path: string }) {
  const log = await repoStub(v.c.env, v.rc.repo).rpcLog(oid, { path, limit: 1 });
  const e = log.entries[0];
  if (!e) return null;
  return (
    <div class="lastcommit">
      <Avatar name={e.author.name} size="sm" />
      <strong class="small">{e.author.name}</strong>
      <a class="small muted ellipsis grow" href={`${v.base}/commit/${e.oid}`}>
        {e.summary}
      </a>
      <a class="sha" href={`${v.base}/commit/${e.oid}`}>
        {shortSha(e.oid)}
      </a>
      <span class="small muted nowrap">
        <Time ts={e.committer.time} />
      </span>
      <a class="btn sm ghost" href={`${v.base}/commits/${encPath(path ? "" : "")}${""}`.replace(/\/$/, "")} style="display:none"></a>
    </div>
  );
}

async function treeView(v: RV, ref: string, oid: string, path: string) {
  const stub = repoStub(v.c.env, v.rc.repo);
  const t = await stub.rpcTree(oid, path);
  if (!t) throw new HttpError(404, "Path not found");
  if (t.kind === "blob") return v.c.redirect(`${v.base}/blob/${encPath(ref)}/${encPath(path)}`);
  const refs = await getRefs(v);
  const readme = t.entries.find((e) => e.kind === "blob" && /^readme(\.(md|markdown|txt|rst))?$/i.test(e.name));
  let readmeHtml = null;
  if (readme) {
    const b = await stub.rpcBlobByOid(readme.oid, 500_000);
    if (b?.text != null) {
      const dir = path ? path + "/" : "";
      readmeHtml = (
        <div class="box mt16">
          <div class="box-head">
            <Icon name="book" /> <strong>{readme.name}</strong>
          </div>
          {/\.(md|markdown)$/i.test(readme.name) ? (
            <Markdown src={b.text} opts={{ repoBase: v.base, fileBase: { raw: `${v.base}/raw/${encPath(ref)}/${encPath(dir).replace(/\/$/, "")}`.replace(/\/$/, ""), blob: `${v.base}/blob/${encPath(ref)}/${encPath(dir)}`.replace(/\/$/, "") } }} />
          ) : (
            <pre style="padding:16px;white-space:pre-wrap">{b.text}</pre>
          )}
        </div>
      );
    }
  }
  const isRoot = !path;
  const repo = v.rc.repo;
  const priv = parseJsonArray(repo.private_branches);
  const stats = isRoot ? await stub.rpcStats() : null;
  const body = (
    <div class={isRoot ? "layout-2" : ""}>
      <div>
        <div class="toolbar">
          <RefSelector v={v} current={ref} kind="tree" pathSuffix={path} />
          {!isRoot ? <Crumbs v={v} ref={ref} path={path} kind="tree" /> : (
            <span class="small muted">
              <a href={`${v.base}/branches`}>
                <Icon name="branch" /> {refs.branches.length} branches
              </a>{" "}
              ·{" "}
              <a href={`${v.base}/tags`}>
                <Icon name="tag" /> {refs.tags.length} tags
              </a>
            </span>
          )}
          <div class="right row">
            <button class="btn" type="button" data-finder={`/api/v1/repos/${repo.owner}/${repo.name}/tree?recursive=1&ref=${encodeURIComponent(ref)}`} data-finder-base={`${v.base}/blob/${encPath(ref)}/`}>
              <Icon name="search" /> Go to file <kbd>t</kbd>
            </button>
            {v.canWrite && refs.branches.some((b) => b.name === ref) ? (
              <details class="dropdown">
                <summary class="btn">
                  <Icon name="plus" /> Add file <Icon name="chevron" />
                </summary>
                <div class="menu">
                  <a href={`${v.base}/new/${encPath(ref)}/${encPath(path)}`.replace(/\/$/, "")}>
                    <Icon name="file" /> Create new file
                  </a>
                  <a href={`${v.base}/upload/${encPath(ref)}/${encPath(path)}`.replace(/\/$/, "")}>
                    <Icon name="upload" /> Upload files
                  </a>
                </div>
              </details>
            ) : null}
            <CloneMenu v={v} ref={ref} />
          </div>
        </div>
        <div class="box">
          {await LastCommit({ v, oid, path })}
          <table class="files" data-last-commits={`/api/v1/repos/${repo.owner}/${repo.name}/tree-commits?ref=${encodeURIComponent(oid)}&path=${encodeURIComponent(path)}`} data-commit-base={`${v.base}/commit/`}>
            {path ? (
              <tr>
                <td class="name" colspan={3}>
                  <a href={`${v.base}/tree/${encPath(ref)}/${encPath(path.split("/").slice(0, -1).join("/"))}`.replace(/\/$/, "")}>..</a>
                </td>
              </tr>
            ) : null}
            {t.entries.map((e) => {
              const p = (path ? path + "/" : "") + e.name;
              const href = e.kind === "tree" ? `${v.base}/tree/${encPath(ref)}/${encPath(p)}` : e.kind === "submodule" ? "#" : `${v.base}/blob/${encPath(ref)}/${encPath(p)}`;
              return (
                <tr data-name={e.name}>
                  <td class="name">
                    <a href={href}>
                      <Icon name={e.kind === "tree" ? "folder" : e.kind === "submodule" ? "archive" : e.kind === "symlink" ? "link" : "file"} class={e.kind === "tree" ? "dir" : ""} />
                      {e.name}
                    </a>
                    {e.kind === "submodule" ? <span class="faint small"> @ {shortSha(e.oid)}</span> : null}
                  </td>
                  <td class="msg">
                    <span class="faint">&nbsp;</span>
                  </td>
                  <td class="age nowrap small">{e.kind === "blob" ? humanSize(e.size) : ""}</td>
                </tr>
              );
            })}
          </table>
        </div>
        {readmeHtml}
      </div>
      {isRoot ? (
        <aside class="sidebar">
          <div class="sect">
            <h3>About</h3>
            <p class="muted">{repo.description || <span class="faint">No description provided.</span>}</p>
            <div class="col small muted">
              <span>
                <Icon name={repo.visibility === "public" ? "globe" : "lock"} /> {repo.visibility === "public" ? "Public repository" : "Private repository"}
              </span>
              {priv.length && v.canTriage ? (
                <span>
                  <Icon name="eyeOff" /> Private branches: <code>{priv.join(", ")}</code>
                </span>
              ) : null}
              <span>
                <Icon name="history" /> <a href={`${v.base}/commits/${encPath(ref)}`}>{stats?.commits ?? 0} commits</a>
              </span>
              <span>
                <Icon name="archive" /> {humanSize(stats?.bytes ?? 0)} of objects
              </span>
              {repo.pushed_at ? (
                <span>
                  <Icon name="clock" /> Updated <Time ts={repo.pushed_at} />
                </span>
              ) : null}
              {repo.mirror_url && v.canAdmin ? (
                <span>
                  <Icon name="refresh" /> Mirrors to {new URL(repo.mirror_url).host}
                </span>
              ) : null}
            </div>
          </div>
          <div class="sect">
            <h3>Clone</h3>
            <div class="copy-row">
              <input type="text" readonly value={cloneUrls(v).https} />
              <button class="btn" type="button" data-copy={cloneUrls(v).https}>
                <Icon name="copy" />
              </button>
            </div>
          </div>
          <div class="sect">
            <h3>Agent prompts</h3>
            <PromptCard prompts={repoPrompts(v)} title="Copy into your coding agent" compact />
          </div>
          {v.rc.repo.visibility === "public" && v.user ? (
            <div class="sect">
              <h3>Public</h3>
              <span class="small muted">Anyone can read this repository and clone it without signing in — except private branches.</span>
            </div>
          ) : null}
        </aside>
      ) : null}
    </div>
  );
  return RepoPage(v, "code", path || "Code", body);
}

function EmptyRepo({ v }: { v: RV }) {
  const url = cloneUrls(v).https;
  const b = v.rc.repo.default_branch;
  return (
    <>
    {v.canWrite ? (
      <div class="mb16">
        <PromptCard prompts={[emptyRepoPrompt(v)]} title="Let your coding agent push a project here — copy this into it" />
      </div>
    ) : null}
    <div class="box">
      <div class="box-head">
        <strong>Quick setup</strong>
        <span class="muted small">— this repository is empty</span>
      </div>
      <div class="box-body">
        <div class="copy-row mb16">
          <input type="text" readonly value={url} />
          <button class="btn" type="button" data-copy={url}>
            <Icon name="copy" />
          </button>
        </div>
        <h3>…create a new repository on the command line</h3>
        <pre class="secret" style="user-select:text">{`echo "# ${v.rc.repo.name}" >> README.md
git init
git add README.md
git commit -m "first commit"
git branch -M ${b}
git remote add origin ${url}
git push -u origin ${b}`}</pre>
        <h3 class="mt16">…or push an existing repository</h3>
        <pre class="secret" style="user-select:text">{`git remote add origin ${url}
git push -u origin --all
git push origin --tags`}</pre>
        <p class="muted small mt16">
          Use a <a href="/settings/tokens">personal access token</a> as password. Tip: <code>git push -o mr.create</code> opens a merge request automatically.
        </p>
        {v.canWrite ? (
          <p class="mt16">
            <a class="btn" href={`${v.base}/new/${encPath(b)}`}>
              <Icon name="file" /> Create a file in the browser
            </a>
          </p>
        ) : null}
      </div>
    </div>
    </>
  );
}

async function blobView(v: RV, ref: string, oid: string, path: string) {
  const stub = repoStub(v.c.env, v.rc.repo);
  const b = await stub.rpcBlob(oid, path, 2_000_000);
  if (!b) {
    const t = await stub.rpcTree(oid, path);
    if (t?.kind === "tree") return v.c.redirect(`${v.base}/tree/${encPath(ref)}/${encPath(path)}`);
    throw new HttpError(404, "File not found");
  }
  const isBranch = (await getRefs(v)).branches.some((x) => x.name === ref);
  const rawUrl = `${v.base}/raw/${encPath(ref)}/${encPath(path)}`;
  const isMd = /\.(md|markdown|mdx)$/i.test(path);
  const showSource = v.c.req.query("plain") === "1";
  const lines = b.text != null ? b.text.split("\n") : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const lang = langFor(path);
  const lfs = b.binary ? null : parseLfsPointer(b.text);
  let content;
  if (IMG.test(path) || /\.svg$/i.test(path)) {
    content = (
      <div class="box-body" style="text-align:center;background:var(--bg2)">
        <img src={rawUrl} alt={path} style="max-width:100%" />
      </div>
    );
  } else if (lfs) {
    content = (
      <div class="empty">
        Stored in Git LFS ({humanSize(lfs.size)}). <a href={`${rawUrl}?download=1`}>Download</a>
      </div>
    );
  } else if (b.binary) {
    content = (
      <div class="empty">
        Binary file ({humanSize(b.size)}). <a href={rawUrl}>View raw</a>
      </div>
    );
  } else if (isMd && !showSource) {
    const dir = path.split("/").slice(0, -1).join("/");
    content = <Markdown src={b.text ?? ""} opts={{ repoBase: v.base, fileBase: { raw: `${v.base}/raw/${encPath(ref)}${dir ? "/" + encPath(dir) : ""}`, blob: `${v.base}/blob/${encPath(ref)}${dir ? "/" + encPath(dir) : ""}` } }} />;
  } else if (b.truncated) {
    content = (
      <div class="empty">
        File too large to display ({humanSize(b.size)}). <a href={rawUrl}>View raw</a>
      </div>
    );
  } else {
    content = (
      <div class="blob">
        <table data-lang={lang} data-hl={lines.length < 5000 ? "1" : "0"}>
          {lines.map((l, i) => (
            <tr id={`L${i + 1}`}>
              <td class="ln">
                <a href={`#L${i + 1}`}>{i + 1}</a>
              </td>
              <td class="lc">{l}</td>
            </tr>
          ))}
        </table>
      </div>
    );
  }
  const body = (
    <>
      <div class="toolbar">
        <RefSelector v={v} current={ref} kind="blob" pathSuffix={path} />
        <Crumbs v={v} ref={ref} path={path} kind="blob" />
        <div class="right row">
          <button class="btn" type="button" data-copy={path} title="Copy path">
            <Icon name="copy" />
          </button>
        </div>
      </div>
      <div class="box">
        {await LastCommit({ v, oid, path })}
        <div class="box-head">
          <span class="small muted">
            {b.text != null && !b.binary && !lfs ? `${lines.length} lines · ` : ""}
            {humanSize(lfs?.size ?? b.size)}
            {lfs ? " · Git LFS" : ""}
            {b.mode === "100755" ? " · executable" : ""}
          </span>
          <div class="right row">
            {isMd && !lfs ? (
              <div class="btn-group">
                <a class={`btn sm ${!showSource ? "primary" : ""}`} href="?">
                  Preview
                </a>
                <a class={`btn sm ${showSource ? "primary" : ""}`} href="?plain=1">
                  Code
                </a>
              </div>
            ) : null}
            <a class="btn sm" href={rawUrl}>
              Raw
            </a>
            <a class="btn sm" href={`${rawUrl}?download=1`}>
              <Icon name="download" />
            </a>
            <a class="btn sm" href={`${v.base}/commits/${encPath(ref)}/${encPath(path)}`}>
              <Icon name="history" /> History
            </a>
            {v.canWrite && isBranch && !lfs && editable({ ...b, truncated: b.size > 5_000_000 }) ? (
              <a class="btn sm" href={`${v.base}/edit/${encPath(ref)}/${encPath(path)}`} title="Edit this file">
                <Icon name="pencil" />
              </a>
            ) : null}
            {v.canWrite && isBranch ? (
              <a class="btn sm danger" href={`${v.base}/delete/${encPath(ref)}/${encPath(path)}`} title="Delete this file">
                <Icon name="trash" />
              </a>
            ) : null}
          </div>
        </div>
        {content}
      </div>
    </>
  );
  return RepoPage(v, "code", path, body);
}

function mimeFor(path: string, binary: boolean) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const m: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", bmp: "image/bmp", pdf: "application/pdf", svg: "image/svg+xml", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", zip: "application/zip", gz: "application/gzip", wasm: "application/wasm" };
  if (m[ext]) return m[ext];
  return binary ? "application/octet-stream" : "text/plain; charset=utf-8";
}

async function rawView(v: RV, ref: string, oid: string, path: string) {
  const b = await repoStub(v.c.env, v.rc.repo).rpcBlobStream(oid, path);
  if (!b) throw new HttpError(404, "File not found");
  const headers: Record<string, string> = {
    "content-type": mimeFor(path, b.binary),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    "cache-control": oid === ref ? `${v.rc.repo.visibility === "public" ? "public" : "private"}, max-age=31536000, immutable` : "no-cache",
  };
  if (v.c.req.query("download")) {
    const file = path.split("/").pop()!;
    // header values are ASCII; filename* carries the real name
    headers["content-disposition"] = `attachment; filename="${file.replace(/[^\x20-\x7e]|["\\%]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file).replace(/['()*]/g, (x) => "%" + x.charCodeAt(0).toString(16))}`;
  }
  if (b.lfs) {
    await b.body.cancel();
    const r = await serveLfs(v.c.env, v.rc.repo.id, b.lfs.oid, v.c.req.raw, { ...headers, "content-type": mimeFor(path, true) });
    if (!r) throw new HttpError(404, "This file is stored in Git LFS, but its content was never uploaded to habeGit");
    return r;
  }
  return new Response(b.body.pipeThrough(new FixedLengthStream(b.size)), { headers });
}

// ------------------------------------------------------------------ editor
/** Only files the text field can hold without losing content. */
const editable = (b: { mode: string; binary: boolean; truncated: boolean; utf8: boolean }) => !b.binary && !b.truncated && b.utf8 && b.mode !== "160000";

async function editorPage(v: RV, mode: "edit" | "new" | "delete" | "upload", ref: string, oid: string, path: string) {
  const stub = repoStub(v.c.env, v.rc.repo);
  let content = "";
  if (mode === "edit" || mode === "delete") {
    const b = await stub.rpcBlob(oid, path, 5_000_000);
    if (!b) throw new HttpError(404, "File not found");
    if (mode === "edit" && !editable(b)) throw new HttpError(400, "This file cannot be edited in the browser (too large, binary, or not UTF-8 text)");
    content = b.text ?? "";
  }
  const action = `${v.base}/${mode}/${encPath(ref)}/${encPath(path)}`.replace(/\/$/, "");
  const defaultMsg = mode === "edit" ? `Update ${path.split("/").pop()}` : mode === "delete" ? `Delete ${path.split("/").pop()}` : mode === "upload" ? "Add files via upload" : "Create new file";
  const body = (
    <form method="post" action={action} enctype={mode === "upload" ? "multipart/form-data" : undefined}>
      <input type="hidden" name="expected" value={oid} />
      <div class="toolbar">
        <span class="crumbs">
          <a href={`${v.base}/tree/${encPath(ref)}`}>{v.rc.repo.name}</a>
          <span class="sep">/</span>
          {mode === "new" ? (
            <>
              {path ? (
                <>
                  <span>{path}</span>
                  <span class="sep">/</span>
                </>
              ) : null}
              <input type="text" name="filename" placeholder="Name your file… (use / for folders)" required autofocus style="min-width:320px" />
            </>
          ) : mode === "upload" ? (
            <span>{path || "(root)"}</span>
          ) : mode === "edit" ? (
            <input type="text" name="filename" value={path} required style="min-width:420px" />
          ) : (
            <strong>{path}</strong>
          )}
        </span>
        <span class="muted small right">
          on <Icon name="branch" /> <code>{ref}</code>
        </span>
      </div>
      {mode === "delete" ? (
        <div class="flash err">You are about to delete <code>{path}</code>.</div>
      ) : mode === "upload" ? (
        <div class="box mb16">
          <div class="box-body">
            <input type="file" name="files" multiple required />
            <p class="small muted mt8">Files up to 25 MB each are committed into <code>{path || "/"}</code>.</p>
          </div>
        </div>
      ) : (
        <div class="box mb16">
          <textarea class="code" name="content" spellcheck={false} data-tab-indent style="border:0;border-radius:0">
            {/* the browser drops one newline at the start of a text field */}
            {"\n" + content}
          </textarea>
        </div>
      )}
      <div class="box">
        <div class="box-head">
          <strong>Commit changes</strong>
        </div>
        <div class="box-body">
          <div class="field">
            <input type="text" name="message" placeholder={defaultMsg} style="width:100%" />
          </div>
          <div class="field">
            <textarea name="description" placeholder="Extended description (optional)" rows={3} style="min-height:70px"></textarea>
          </div>
          <label class="radio-card">
            <input type="radio" name="target" value="direct" checked />
            <span>
              Commit directly to the <code>{ref}</code> branch
            </span>
          </label>
          <label class="radio-card">
            <input type="radio" name="target" value="new" />
            <span>
              Create a <strong>new branch</strong> for this commit and start a merge request
              <br />
              <input type="text" name="new_branch" placeholder={`${v.user?.username ?? "patch"}-patch-${Math.floor(Math.random() * 1000)}`} class="mt8" />
            </span>
          </label>
          <div class="row mt16">
            <button class={`btn ${mode === "delete" ? "danger" : "primary"}`} type="submit">
              {mode === "delete" ? "Delete file" : "Commit changes"}
            </button>
            <a class="btn" href={mode === "new" || mode === "upload" ? `${v.base}/tree/${encPath(ref)}/${encPath(path)}` : `${v.base}/blob/${encPath(ref)}/${encPath(path)}`}>
              Cancel
            </a>
          </div>
        </div>
      </div>
    </form>
  );
  return RepoPage(v, "code", mode === "edit" ? `Editing ${path}` : mode === "new" ? "New file" : mode === "upload" ? "Upload files" : `Delete ${path}`, body);
}

async function editorSubmit(v: RV, mode: "edit" | "new" | "delete" | "upload", ref: string, path: string) {
  const form = await v.c.req.formData();
  const stub = repoStub(v.c.env, v.rc.repo);
  const branchOid = await stub.rpcResolve("refs/heads/" + ref, []);
  if (!branchOid && !(mode === "new" && (await getRefs(v)).empty)) throw new HttpError(400, "You can only commit to a branch");
  const expected = String(form.get("expected") ?? "");
  const changes: { path: string; content?: string; base64?: string; delete?: boolean; fromPath?: string; create?: boolean }[] = [];
  let target = path;
  if (mode === "edit") {
    target = String(form.get("filename") ?? path).replace(/^\/+/, "");
    let content = String(form.get("content") ?? "").replace(/\r\n/g, "\n");
    // text fields always send CRLF and no BOM: keep what the file used before
    const old = await stub.rpcBlob(branchOid!, path, 5_000_000);
    if (old && !editable(old)) throw new HttpError(400, "This file cannot be edited in the browser (too large, binary, or not UTF-8 text)");
    if (old && /\r\n/.test(old.text ?? "") && !/(^|[^\r])\n/.test(old.text ?? "")) content = content.replace(/\n/g, "\r\n");
    if (old && old.data[0] === 0xef && old.data[1] === 0xbb && old.data[2] === 0xbf) content = "\ufeff" + content;
    changes.push({ path: target, content, fromPath: target !== path ? path : undefined });
  } else if (mode === "new") {
    target = ((path ? path + "/" : "") + String(form.get("filename") ?? "")).replace(/^\/+/, "");
    changes.push({ path: target, content: String(form.get("content") ?? "").replace(/\r\n/g, "\n"), create: true });
  } else if (mode === "delete") {
    changes.push({ path, delete: true });
  } else {
    for (const f of form.getAll("files")) {
      if (typeof f === "string") continue;
      const file = f as File;
      if (file.size > 25 * 1024 * 1024) throw new HttpError(400, `${file.name} is larger than 25 MB`);
      const buf = new Uint8Array(await file.arrayBuffer());
      let s = "";
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      changes.push({ path: (path ? path + "/" : "") + file.name, base64: btoa(s) });
    }
    if (!changes.length) throw new HttpError(400, "No files selected");
  }
  const defaultMsg = mode === "edit" ? `Update ${target.split("/").pop()}` : mode === "delete" ? `Delete ${path.split("/").pop()}` : mode === "upload" ? "Add files via upload" : `Create ${target.split("/").pop()}`;
  const message = (String(form.get("message") || "").trim() || defaultMsg) + (String(form.get("description") || "").trim() ? "\n\n" + String(form.get("description")).trim() : "");
  const newBranch = branchOid && form.get("target") === "new" ? String(form.get("new_branch") || "").trim() || `${v.user!.username}-patch-${Date.now() % 10000}` : null;
  await assertDirectCommit(v.c.env, v.rc.repo, v.rc.level, newBranch ?? ref);
  try {
    const r = await stub.rpcCommitFiles({
      branch: newBranch ?? ref,
      expectedOid: newBranch ? null : expected && expected !== branchOid ? expected : branchOid,
      startFrom: newBranch ? branchOid! : undefined,
      changes,
      message,
      author: personFor(v.user),
    });
    emit(v.c.env, waitUntil(v.c), { kind: "push", repoId: v.rc.repo.id, actorId: v.user!.id, updates: [{ ref: "refs/heads/" + (newBranch ?? ref), old: newBranch || !branchOid ? "0".repeat(40) : branchOid, new: r.oid }] });
    if (newBranch) return redirect(v.c, `${v.base}/merge_requests/new?source=${encodeURIComponent(newBranch)}&target=${encodeURIComponent(ref)}`);
    if (mode === "delete") return redirect(v.c, `${v.base}/tree/${encPath(ref)}/${encPath(path.split("/").slice(0, -1).join("/"))}`.replace(/\/$/, ""), { ok: "File deleted" });
    if (mode === "upload") return redirect(v.c, `${v.base}/tree/${encPath(ref)}/${encPath(path)}`.replace(/\/$/, ""), { ok: `${changes.length} file(s) committed` });
    return redirect(v.c, `${v.base}/blob/${encPath(ref)}/${encPath(target)}`, { ok: "Changes committed" });
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
}

// ------------------------------------------------------------------ commits
async function commitsView(v: RV, ref: string, oid: string, path: string) {
  const page = Math.max(1, parseInt(v.c.req.query("page") ?? "1", 10) || 1);
  const per = 35;
  const log = await repoStub(v.c.env, v.rc.repo).rpcLog(oid, { path, skip: (page - 1) * per, limit: per });
  const groups = new Map<string, typeof log.entries>();
  for (const e of log.entries) {
    const d = new Date(e.committer.time * 1000).toISOString().slice(0, 10);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d)!.push(e);
  }
  const body = (
    <>
      <div class="toolbar">
        <RefSelector v={v} current={ref} kind="commits" pathSuffix={path} />
        {path ? (
          <span class="crumbs">
            History for&nbsp;<Crumbs v={v} ref={ref} path={path} kind="tree" />
          </span>
        ) : (
          <h2 style="margin:0">Commits</h2>
        )}
      </div>
      {!log.entries.length ? (
        <div class="box">
          <EmptyState icon="history" title="No commits" />
        </div>
      ) : null}
      {[...groups].map(([day, entries]) => (
        <div class="commit-group">
          <h4>
            <Icon name="commit" /> Commits on {new Date(day + "T00:00:00Z").toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}
          </h4>
          <div class="box list">
            {entries.map((e) => (
              <div class="item">
                <div class="grow">
                  <a class="commit-title" href={`${v.base}/commit/${e.oid}`}>
                    {e.summary}
                  </a>
                  <div class="small muted row mt8" style="margin-top:2px">
                    <Avatar name={e.author.name} size="sm" /> <strong>{e.author.name}</strong> committed <Time ts={e.committer.time} />
                    {e.parents.length > 1 ? <span class="badge">merge</span> : null}
                  </div>
                </div>
                <a class="sha" href={`${v.base}/commit/${e.oid}`}>
                  {shortSha(e.oid)}
                </a>
                <button class="btn sm ghost" type="button" data-copy={e.oid} title="Copy full SHA">
                  <Icon name="copy" />
                </button>
                <a class="btn sm ghost" href={`${v.base}/tree/${e.oid}`} title="Browse files at this commit">
                  <Icon name="code" />
                </a>
              </div>
            ))}
          </div>
        </div>
      ))}
      <div class="pagination">
        {page > 1 ? (
          <a class="btn" href={`?page=${page - 1}`}>
            Newer
          </a>
        ) : null}
        {log.hasMore ? (
          <a class="btn" href={`?page=${page + 1}`}>
            Older
          </a>
        ) : null}
      </div>
    </>
  );
  return RepoPage(v, "commits", "Commits", body);
}

async function commitView(v: RV, rev: string) {
  const stub = repoStub(v.c.env, v.rc.repo);
  const oid = await stub.rpcResolve(rev, v.rc.hidden);
  if (!oid) throw new HttpError(404, "Commit not found");
  const c = await stub.rpcCommit(oid);
  const diff = await stub.rpcDiff(c.parents[0] ?? null, oid, { maxBytes: 1_500_000 });
  const rest = c.message.slice(c.summary.length).trim();
  const body = (
    <>
      <div class="box mb16">
        <div class="box-body">
          <h2 style="font-weight:500">{c.summary}</h2>
          {rest ? <pre style="white-space:pre-wrap;font-family:var(--sans);font-size:14px;margin:8px 0 0">{rest}</pre> : null}
        </div>
        <div class="box-head" style="border-top:1px solid var(--border);border-bottom:0">
          <Avatar name={c.author.name} size="sm" />
          <strong>{c.author.name}</strong>
          <span class="muted small">
            authored <Time ts={c.author.time} />
            {c.committer.name !== c.author.name ? ` · committed by ${c.committer.name}` : ""}
          </span>
          <span class="right small muted row">
            {c.parents.length ? (
              <>
                {c.parents.length} parent{c.parents.length > 1 ? "s" : ""}{" "}
                {c.parents.map((p) => (
                  <a class="sha" href={`${v.base}/commit/${p}`}>
                    {shortSha(p)}
                  </a>
                ))}
              </>
            ) : (
              "root commit"
            )}
            · commit <span class="sha">{oid}</span>
            <a class="btn sm" href={`${v.base}/tree/${oid}`}>
              Browse files
            </a>
          </span>
        </div>
      </div>
      <DiffSummary files={diff.files} additions={diff.additions} deletions={diff.deletions} />
      <DiffView files={diff.files} mdOpts={{ repoBase: v.base }} />
    </>
  );
  return RepoPage(v, "commits", c.summary, body);
}

// ------------------------------------------------------------------ branches & tags
async function branchesView(v: RV) {
  const refs = await getRefs(v);
  const priv = parseJsonArray(v.rc.repo.private_branches);
  const rules = await getBranchRules(v.c.env, v.rc.repo.id);
  const mrs = (await v.c.env.DB.prepare("SELECT number, source_branch, state FROM merge_requests WHERE repo_id = ? AND state = 'open'").bind(v.rc.repo.id).all<{ number: number; source_branch: string }>()).results;
  const body = (
    <>
      <div class="toolbar">
        <h2 style="margin:0">Branches</h2>
        {v.canWrite ? (
          <form class="row right" method="post" action={`${v.base}/branches`}>
            <input type="text" name="name" placeholder="new-branch-name" required pattern="[A-Za-z0-9._/\-]+" />
            <span class="small muted">from</span>
            <select name="from">
              {refs.branches.map((b) => (
                <option value={b.name} selected={b.name === v.rc.repo.default_branch}>
                  {b.name}
                </option>
              ))}
            </select>
            <button class="btn primary" type="submit">
              <Icon name="branch" /> Create branch
            </button>
          </form>
        ) : null}
      </div>
      <div class="box list">
        {!refs.branches.length ? <EmptyState icon="branch" title="No branches yet" /> : null}
        {refs.branches.map((b) => {
          const isPriv = matchesAny("refs/heads/" + b.name, priv);
          const prot = rules.find((r) => matchesAny("refs/heads/" + b.name, [r.pattern]));
          const mr = mrs.find((m) => m.source_branch === b.name);
          return (
            <div class="item">
              <Icon name="branch" />
              <div class="grow">
                <a href={`${v.base}/tree/${encPath(b.name)}`} style="font-weight:600;font-family:var(--mono);font-size:13px">
                  {b.name}
                </a>{" "}
                {b.name === v.rc.repo.default_branch ? <span class="badge">default</span> : null} {isPriv ? <span class="badge lock">private</span> : null} {prot ? <span class="badge">protected</span> : null}
                <div class="small muted">
                  Updated <Time ts={b.time} /> by {b.author} · <a href={`${v.base}/commit/${b.oid}`} class="muted">{b.summary}</a>
                </div>
              </div>
              {mr ? (
                <a class="btn sm" href={`${v.base}/merge_requests/${mr.number}`}>
                  <Icon name="mr" /> !{mr.number}
                </a>
              ) : b.name !== v.rc.repo.default_branch && v.canWrite ? (
                <a class="btn sm" href={`${v.base}/merge_requests/new?source=${encodeURIComponent(b.name)}`}>
                  <Icon name="mr" /> New MR
                </a>
              ) : null}
              {b.name !== v.rc.repo.default_branch ? (
                <a class="btn sm ghost" href={`${v.base}/compare/${encPath(v.rc.repo.default_branch)}...${encPath(b.name)}`}>
                  Compare
                </a>
              ) : null}
              {v.canWrite && b.name !== v.rc.repo.default_branch ? (
                <form method="post" action={`${v.base}/branches/delete`} data-confirm={`Delete branch ${b.name}?`}>
                  <input type="hidden" name="name" value={b.name} />
                  <button class="btn sm danger" type="submit" title="Delete branch">
                    <Icon name="trash" />
                  </button>
                </form>
              ) : null}
            </div>
          );
        })}
      </div>
    </>
  );
  return RepoPage(v, "code", "Branches", body);
}

async function tagsView(v: RV) {
  const refs = await getRefs(v);
  const body = (
    <>
      <h2>Tags</h2>
      <div class="box list">
        {!refs.tags.length ? <EmptyState icon="tag" title="No tags yet" /> : null}
        {refs.tags.map((t) => (
          <div class="item">
            <Icon name="tag" />
            <div class="grow">
              <a href={`${v.base}/tree/${encPath(t.name)}`} style="font-weight:600">
                {t.name}
              </a>{" "}
              {t.annotated ? <span class="badge">annotated</span> : null}
              <div class="small muted">
                <Time ts={t.time} /> · <a class="muted" href={`${v.base}/commit/${t.target}`}>{t.summary}</a>
              </div>
            </div>
            <a class="sha" href={`${v.base}/commit/${t.target}`}>
              {shortSha(t.target)}
            </a>
            <a class="btn sm" href={`${v.base}/archive/${encPath(t.name)}.tar.gz`}>
              <Icon name="download" /> tar.gz
            </a>
          </div>
        ))}
      </div>
    </>
  );
  return RepoPage(v, "code", "Tags", body);
}

async function compareView(v: RV, spec: string) {
  const refs = await getRefs(v);
  const [baseRef, headRef] = spec.includes("...") ? spec.split("...") : [v.rc.repo.default_branch, spec];
  const stub = repoStub(v.c.env, v.rc.repo);
  const base = baseRef ? await stub.rpcResolve(decodeURIComponent(baseRef), v.rc.hidden) : null;
  const head = headRef ? await stub.rpcResolve(decodeURIComponent(headRef), v.rc.hidden) : null;
  const picker = (
    <form class="row wrap mb16" method="get" action={`${v.base}/compare`} data-compare-form>
      <Icon name="merge" />
      <span class="small muted">base:</span>
      <select name="base">
        {refs.branches.map((b) => (
          <option selected={b.name === decodeURIComponent(baseRef ?? "")}>{b.name}</option>
        ))}
      </select>
      <span>←</span>
      <span class="small muted">compare:</span>
      <select name="head">
        {refs.branches.map((b) => (
          <option selected={b.name === decodeURIComponent(headRef ?? "")}>{b.name}</option>
        ))}
      </select>
      <button class="btn" type="submit">
        Compare
      </button>
    </form>
  );
  if (!base || !head) return RepoPage(v, "code", "Compare", <>{picker}<div class="box"><EmptyState icon="merge" title="Choose two branches to compare" /></div></>);
  const cmp = await stub.rpcCompare(base, head);
  const diff = await stub.rpcDiff(cmp.mergeBase, head, { maxBytes: 1_500_000 });
  const isBranch = refs.branches.some((b) => b.name === decodeURIComponent(headRef));
  const body = (
    <>
      {picker}
      <div class="box mb16">
        <div class="box-body row">
          <span>
            <strong>{cmp.ahead}</strong> commit{cmp.ahead === 1 ? "" : "s"} ahead, <strong>{cmp.behind}</strong> behind <code>{decodeURIComponent(baseRef)}</code>
          </span>
          {v.canWrite && isBranch && cmp.ahead > 0 ? (
            <a class="btn green right" href={`${v.base}/merge_requests/new?source=${encodeURIComponent(decodeURIComponent(headRef))}&target=${encodeURIComponent(decodeURIComponent(baseRef))}`}>
              <Icon name="mr" /> Create merge request
            </a>
          ) : null}
        </div>
      </div>
      {cmp.commits.length ? (
        <div class="box list mb16">
          {cmp.commits.map((c) => (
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
          ))}
        </div>
      ) : null}
      <DiffSummary files={diff.files} additions={diff.additions} deletions={diff.deletions} />
      <DiffView files={diff.files} />
    </>
  );
  return RepoPage(v, "code", "Compare", body);
}

async function searchView(v: RV) {
  const q = (v.c.req.query("q") ?? "").trim();
  const refs = await getRefs(v);
  const ref = v.c.req.query("ref") || refs.head;
  let results = null;
  if (q.length >= 2) {
    const oid = await repoStub(v.c.env, v.rc.repo).rpcResolve(ref, v.rc.hidden);
    if (oid) results = await repoStub(v.c.env, v.rc.repo).rpcSearch(oid, q, 100);
  }
  const body = (
    <>
      <form class="filters" method="get">
        <input type="search" name="q" value={q} placeholder="Search code in this repository…" autofocus />
        <input type="hidden" name="ref" value={ref} />
        <button class="btn primary" type="submit">
          <Icon name="search" /> Search
        </button>
      </form>
      {results ? (
        <>
          <p class="muted small">
            {results.results.length} file{results.results.length === 1 ? "" : "s"} matched on <code>{ref}</code>
            {results.truncated ? " (results truncated)" : ""}
          </p>
          {results.results.map((r) => (
            <div class="box mb8">
              <div class="box-head">
                <a href={`${v.base}/blob/${encPath(ref)}/${encPath(r.path)}`} class="mono">
                  {r.path}
                </a>
              </div>
              {r.matches.length ? (
                <div class="blob">
                  <table>
                    {r.matches.map((m) => (
                      <tr>
                        <td class="ln">
                          <a href={`${v.base}/blob/${encPath(ref)}/${encPath(r.path)}#L${m.line}`}>{m.line}</a>
                        </td>
                        <td class="lc">{m.text}</td>
                      </tr>
                    ))}
                  </table>
                </div>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </>
  );
  return RepoPage(v, "code", "Search", body);
}

// ------------------------------------------------------------------ routes
export function registerCodeRoutes(app: Hono<AppEnv>, prefix: string, publicMode: boolean) {
  const R = `${prefix}/:owner/:repo`;
  app.get(R, async (c) => {
    const v = await repoView(c, publicMode);
    const refs = await getRefs(v);
    if (refs.empty || !refs.headExists) {
      if (!refs.empty && refs.branches.length) return treeView(v, refs.branches[0].name, refs.branches[0].oid, "");
      return RepoPage(v, "code", "Code", <EmptyRepo v={v} />);
    }
    const oid = refs.branches.find((b) => b.name === refs.head)!.oid;
    return treeView(v, refs.head, oid, "");
  });
  app.get(`${R}/tree/*`, async (c) => {
    const v = await repoView(c, publicMode);
    const sp = await splitRefPath(v, pathAfter(c, "/tree/"));
    if (!sp) throw new HttpError(404, "Branch or path not found");
    return treeView(v, sp.ref, sp.oid, sp.path);
  });
  app.get(`${R}/blob/*`, async (c) => {
    const v = await repoView(c, publicMode);
    const sp = await splitRefPath(v, pathAfter(c, "/blob/"));
    if (!sp) throw new HttpError(404, "Branch or path not found");
    return blobView(v, sp.ref, sp.oid, sp.path);
  });
  app.get(`${R}/raw/*`, async (c) => {
    const v = await repoView(c, publicMode);
    const sp = await splitRefPath(v, pathAfter(c, "/raw/"));
    if (!sp) throw new HttpError(404, "Branch or path not found");
    return rawView(v, sp.ref, sp.oid, sp.path);
  });
  app.get(`${R}/commits`, async (c) => {
    const v = await repoView(c, publicMode);
    const refs = await getRefs(v);
    const b = refs.branches.find((x) => x.name === refs.head) ?? refs.branches[0];
    if (!b) return RepoPage(v, "commits", "Commits", <div class="box"><EmptyState icon="history" title="No commits yet" /></div>);
    return commitsView(v, b.name, b.oid, "");
  });
  app.get(`${R}/commits/*`, async (c) => {
    const v = await repoView(c, publicMode);
    const sp = await splitRefPath(v, pathAfter(c, "/commits/"));
    if (!sp) throw new HttpError(404, "Branch not found");
    return commitsView(v, sp.ref, sp.oid, sp.path);
  });
  app.get(`${R}/commit/:sha`, async (c) => commitView(await repoView(c, publicMode), c.req.param("sha")));
  app.get(`${R}/branches`, async (c) => branchesView(await repoView(c, publicMode)));
  app.get(`${R}/tags`, async (c) => tagsView(await repoView(c, publicMode)));
  app.get(`${R}/compare`, async (c) => {
    const v = await repoView(c, publicMode);
    const b = c.req.query("base");
    const h = c.req.query("head");
    if (b && h) return c.redirect(`${v.base}/compare/${encPath(b)}...${encPath(h)}`);
    return compareView(v, "");
  });
  app.get(`${R}/compare/*`, async (c) => compareView(await repoView(c, publicMode), pathAfter(c, "/compare/")));
  app.get(`${R}/search`, async (c) => searchView(await repoView(c, publicMode)));
  app.get(`${R}/archive/*`, async (c) => {
    const v = await repoView(c, publicMode);
    const rest = pathAfter(c, "/archive/").replace(/\.tar\.gz$/, "").replace(/\.tgz$/, "");
    const ref = decodeURIComponent(rest);
    const oid = await repoStub(c.env, v.rc.repo).rpcResolve(ref, v.rc.hidden);
    if (!oid) throw new HttpError(404, "ref not found");
    const name = `${v.rc.repo.name}-${ref.replace(/[^A-Za-z0-9._-]/g, "-")}`;
    const stream = await repoStub(c.env, v.rc.repo).rpcArchive(oid, name);
    return new Response(stream, { headers: { "content-type": "application/gzip", "content-disposition": `attachment; filename="${name}.tar.gz"` } });
  });

  if (publicMode) return;
  // an empty repository has no branch yet: its first file creates the default branch
  const editTarget = async (v: RV, mode: string, rest: string) =>
    (await splitRefPath(v, rest)) ?? (mode === "new" && (await getRefs(v)).empty ? { ref: v.rc.repo.default_branch, oid: "", path: "" } : null);
  for (const mode of ["edit", "new", "delete", "upload"] as const) {
    app.get(`${R}/${mode}/*`, async (c) => {
      const v = await repoView(c, false, "write");
      const sp = await editTarget(v, mode, pathAfter(c, `/${mode}/`));
      if (!sp) throw new HttpError(404, "Branch not found");
      return editorPage(v, mode, sp.ref, sp.oid, sp.path);
    });
    app.post(`${R}/${mode}/*`, async (c) => {
      const v = await repoView(c, false, "write");
      const sp = await editTarget(v, mode, pathAfter(c, `/${mode}/`));
      if (!sp) throw new HttpError(404, "Branch not found");
      return editorSubmit(v, mode, sp.ref, sp.path);
    });
  }
  // new file in an empty repository
  app.get(`${R}/new`, async (c) => {
    const v = await repoView(c, false, "write");
    return editorPage(v, "new", v.rc.repo.default_branch, "", "");
  });
  app.post(`${R}/branches`, async (c) => {
    const v = await repoView(c, false, "write");
    const f = await c.req.formData();
    const name = String(f.get("name") ?? "").trim();
    try {
      await assertDirectCommit(c.env, v.rc.repo, v.rc.level, name);
    } catch (e) {
      return redirect(c, `${v.base}/branches`, { err: (e as Error).message });
    }
    const stub = repoStub(c.env, v.rc.repo);
    const from = await stub.rpcResolve(String(f.get("from") ?? v.rc.repo.default_branch), []);
    if (!from) return redirect(c, `${v.base}/branches`, { err: "Start point not found" });
    try {
      await stub.rpcUpdateRef("refs/heads/" + name, "0".repeat(40), from);
    } catch (e) {
      return redirect(c, `${v.base}/branches`, { err: (e as Error).message });
    }
    emit(c.env, waitUntil(c), { kind: "push", repoId: v.rc.repo.id, actorId: v.user!.id, updates: [{ ref: "refs/heads/" + name, old: "0".repeat(40), new: from }] });
    return redirect(c, `${v.base}/branches`, { ok: `Branch ${name} created` });
  });
  app.post(`${R}/branches/delete`, async (c) => {
    const v = await repoView(c, false, "write");
    const f = await c.req.formData();
    const name = String(f.get("name") ?? "");
    if (name === v.rc.repo.default_branch) return redirect(c, `${v.base}/branches`, { err: "Cannot delete the default branch" });
    const rules = await getBranchRules(c.env, v.rc.repo.id);
    const rule = rules.find((r) => matchesAny("refs/heads/" + name, [r.pattern]));
    if (rule && !rule.allow_delete) return redirect(c, `${v.base}/branches`, { err: "Branch is protected" });
    const stub = repoStub(c.env, v.rc.repo);
    const cur = await stub.rpcResolve("refs/heads/" + name, []);
    if (cur) {
      await stub.rpcUpdateRef("refs/heads/" + name, cur, "0".repeat(40));
      emit(c.env, waitUntil(c), { kind: "push", repoId: v.rc.repo.id, actorId: v.user!.id, updates: [{ ref: "refs/heads/" + name, old: cur, new: "0".repeat(40) }] });
    }
    return redirect(c, `${v.base}/branches`, { ok: `Branch ${name} deleted` });
  });
}

export { humanSize, timeAgo };
export type { C };
