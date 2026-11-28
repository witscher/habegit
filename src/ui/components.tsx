/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import type { User, Repo } from "../lib/db";
import { renderMarkdown, type MdOpts } from "./markdown";

const P: Record<string, string> = {
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  issue: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="1.5"/>',
  issueClosed: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  mr: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" x2="6" y1="9" y2="21"/>',
  merge: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
  commit: '<circle cx="12" cy="12" r="3"/><line x1="3" x2="9" y1="12" y2="12"/><line x1="15" x2="21" y1="12" y2="12"/>',
  branch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5"/>',
  board: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M8 7v7"/><path d="M12 7v4"/><path d="M16 7v9"/>',
  roadmap: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M7 7h8"/><path d="M10 12h8"/><path d="M8 17h6"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  milestone: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  comment: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  menu: '<line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/>',
  compass: '<circle cx="12" cy="12" r="10"/><path d="m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12z"/>',
};

export function Icon({ name, class: cls }: { name: keyof typeof P | string; class?: string }) {
  return raw(`<svg class="i ${cls ?? ""}" viewBox="0 0 24 24" aria-hidden="true">${P[name] ?? ""}</svg>`);
}

export const LOGO = raw(
  `<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c6cff"/><stop offset="1" stop-color="#e05ad7"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#lg)"/><g fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="9.5" r="2.6"/><circle cx="10.5" cy="22.5" r="2.6"/><circle cx="21.5" cy="12.5" r="2.6"/><path d="M10.5 12.1v7.8M21.5 15.1c0 4-4.6 4.2-8.4 6"/></g></svg>`,
);

const COLORS = ["#6f42c1", "#0969da", "#1a7f37", "#bf3989", "#cf222e", "#bc4c00", "#5b4cf0", "#0e7490", "#9a6700", "#57606a"];
export function colorFor(name: string) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

export function Avatar({ name, size }: { name: string | null | undefined; size?: "sm" | "md" | "lg" }) {
  const n = name || "?";
  return (
    <span class={`avatar ${size ?? ""}`} style={`background:${colorFor(n)}`} title={n}>
      {n.slice(0, 1)}
    </span>
  );
}

export function timeAgo(ts: number | null | undefined): string {
  if (!ts) return "never";
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 45) return "just now";
  if (s < 90) return "a minute ago";
  if (s < 3600) return `${Math.round(s / 60)} minutes ago`;
  if (s < 5400) return "an hour ago";
  if (s < 86400) return `${Math.round(s / 3600)} hours ago`;
  if (s < 172800) return "yesterday";
  if (s < 30 * 86400) return `${Math.round(s / 86400)} days ago`;
  if (s < 365 * 86400) return `${Math.round(s / (30 * 86400))} months ago`;
  return `${Math.round(s / (365 * 86400))} years ago`;
}

export function fmtDate(ts: number | null | undefined) {
  if (!ts) return "";
  return new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function Time({ ts }: { ts: number | null | undefined }) {
  return (
    <time datetime={ts ? new Date(ts * 1000).toISOString() : ""} title={fmtDate(ts)}>
      {timeAgo(ts)}
    </time>
  );
}

export function Markdown({ src, opts, compact }: { src: string; opts?: MdOpts; compact?: boolean }) {
  return <div class={`markdown-body ${compact ? "compact" : ""}`}>{raw(renderMarkdown(src, opts))}</div>;
}

export function LabelPill({ name, color }: { name: string; color: string }) {
  const c = color.replace("#", "");
  const r = parseInt(c.slice(0, 2), 16),
    g = parseInt(c.slice(2, 4), 16),
    b = parseInt(c.slice(4, 6), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return (
    <span class="label" style={`background:${color};color:${lum > 0.6 ? "#1f2328" : "#fff"}`}>
      {name}
    </span>
  );
}

export function Flash({ msg }: { msg?: { kind: "ok" | "err" | "info"; text: string } | null }) {
  if (!msg) return null;
  return <div class={`flash ${msg.kind}`}>{msg.text}</div>;
}

export interface LayoutProps {
  title: string;
  user: User | null;
  nav?: string;
  children?: Child;
  publicMode?: boolean;
  head?: Child;
  wide?: boolean;
}

export function Layout({ title, user, nav, children, publicMode, head }: LayoutProps) {
  return (
    <>
    {raw("<!DOCTYPE html>")}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="theme-color" content="#f6f8fa" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#161a22" media="(prefers-color-scheme: dark)" />
        <meta name="apple-mobile-web-app-title" content="habeGit" />
        <link rel="apple-touch-icon" href="/static/favicon.svg" />
        <title>{title} · habeGit</title>
        <link rel="icon" href="/static/favicon.svg" type="image/svg+xml" />
        <link rel="stylesheet" href="/static/app.css" />
        <link rel="stylesheet" href="/static/vendor/hl-light.css" media="(prefers-color-scheme: light)" />
        <link rel="stylesheet" href="/static/vendor/hl-dark.css" media="(prefers-color-scheme: dark)" />
        {head}
      </head>
      <body>
        <header class="top">
          <div class="inner">
            <details class="dropdown mnav">
              <summary class="btn ghost icon-btn" aria-label="Menu">
                <Icon name="menu" />
              </summary>
              <div class="menu">
                {!publicMode && (
                  <form class="msearch" action="/explore" method="get">
                    <input type="search" name="q" placeholder="Search repositories…" aria-label="Search repositories" />
                  </form>
                )}
                {(publicMode
                  ? [["explore", "/p", "compass", "Explore"]]
                  : [
                      ["home", "/", "home", "Dashboard"],
                      ["issues", "/issues", "issue", "Issues"],
                      ["mrs", "/merge_requests", "mr", "Merge requests"],
                      ["roadmap", "/roadmap", "roadmap", "Roadmap"],
                      ["explore", "/explore", "compass", "Explore"],
                    ]
                ).map(([k, href, icon, label]) => (
                  <a href={href} class={nav === k ? "sel" : ""}>
                    <Icon name={icon} /> {label}
                  </a>
                ))}
              </div>
            </details>
            <a class="logo" href={publicMode ? "/p" : "/"}>
              {LOGO}
              <span>habeGit</span>
            </a>
            {publicMode ? (
              <nav class="topnav">
                <a href="/p" class={nav === "explore" ? "on" : ""}>
                  Explore
                </a>
              </nav>
            ) : (
              <nav class="topnav">
                <a href="/" class={nav === "home" ? "on" : ""}>
                  Dashboard
                </a>
                <a href="/issues" class={nav === "issues" ? "on" : ""}>
                  Issues
                </a>
                <a href="/merge_requests" class={nav === "mrs" ? "on" : ""}>
                  Merge requests
                </a>
                <a href="/roadmap" class={nav === "roadmap" ? "on" : ""}>
                  Roadmap
                </a>
                <a href="/explore" class={nav === "explore" ? "on" : ""}>
                  Explore
                </a>
              </nav>
            )}
            {!publicMode && (
              <form class="search" action="/explore" method="get">
                <input type="search" name="q" placeholder="Search repositories…" aria-label="Search repositories" />
              </form>
            )}
            {!publicMode && user ? (
              <div class="row top-actions">
                <details class="dropdown">
                  <summary class="btn ghost icon-btn" title="Create" aria-label="Create">
                    <Icon name="plus" />
                  </summary>
                  <div class="menu">
                    <a href="/new">
                      <Icon name="book" /> New repository
                    </a>
                    <a href="/import">
                      <Icon name="upload" /> Import repository
                    </a>
                  </div>
                </details>
                <details class="dropdown">
                  <summary title={user.username} aria-label="Account menu">
                    <Avatar name={user.username} size="md" />
                  </summary>
                  <div class="menu">
                    <div class="mh">Signed in as {user.username}</div>
                    <hr />
                    <a href={`/${user.username}`}>
                      <Icon name="user" /> Your profile
                    </a>
                    <a href="/settings/tokens">
                      <Icon name="key" /> Access tokens
                    </a>
                    <a href="/settings/profile">
                      <Icon name="settings" /> Settings
                    </a>
                    <a href="/settings/claude">
                      <Icon name="terminal" /> Claude Code setup
                    </a>
                    {user.is_admin ? (
                      <a href="/admin">
                        <Icon name="shield" /> Administration
                      </a>
                    ) : null}
                    <hr />
                    <a href="/cdn-cgi/access/logout">Sign out</a>
                  </div>
                </details>
              </div>
            ) : publicMode ? (
              <a class="btn right" href="/">
                Sign in
              </a>
            ) : null}
          </div>
        </header>
        {children}
        <footer class="footer">
          <span>habeGit — git hosting on Cloudflare</span>
          <span class="right">Workers · Durable Objects · D1 · R2</span>
        </footer>
        <div class="finder" id="finder">
          <div class="panel">
            <input id="finder-input" placeholder="Go to file…" autocomplete="off" />
            <div class="res" id="finder-res"></div>
          </div>
        </div>
        <script src="/static/vendor/highlight.min.js" defer></script>
        <script src="/static/app.js" defer></script>
      </body>
    </html>
    </>
  );
}

export interface RepoNav {
  repo: Repo;
  base: string; // /owner/repo or /p/owner/repo
  tab: string;
  canAdmin: boolean;
  publicMode?: boolean;
  counts?: { issues?: number; mrs?: number };
}

export function RepoHeader({ repo, base, tab, canAdmin, publicMode, counts }: RepoNav) {
  const ownerHref = publicMode ? `/p/${repo.owner}` : `/${repo.owner}`;
  const tabs: [string, string, string, string, number?][] = [
    ["code", "Code", "code", base],
    ["issues", "Issues", "issue", `${base}/issues`, counts?.issues],
    ["mrs", "Merge requests", "mr", `${base}/merge_requests`, counts?.mrs],
    ["board", "Board", "board", `${base}/board`],
    ["roadmap", "Roadmap", "roadmap", `${base}/roadmap`],
    ["commits", "Commits", "history", `${base}/commits`],
  ];
  if (canAdmin && !publicMode) tabs.push(["settings", "Settings", "settings", `${base}/settings`]);
  return (
    <div class="repo-head">
      <div class="inner">
        <div class="repo-title">
          <Icon name={repo.visibility === "public" ? "book" : "lock"} />
          <a href={ownerHref}>{repo.owner}</a>
          <span class="sep">/</span>
          <strong>
            <a href={base}>{repo.name}</a>
          </strong>
          <span class="badge">{repo.visibility === "public" ? "Public" : "Private"}</span>
          {repo.archived ? <span class="badge lock">Archived</span> : null}
          {publicMode ? <span class="badge">read-only view</span> : null}
        </div>
        <nav class="tabs">
          {tabs.map(([k, label, icon, href, n]) => (
            <a href={href} class={tab === k ? "on" : ""}>
              <Icon name={icon} /> {label}
              {n ? <span class="counter">{n}</span> : null}
            </a>
          ))}
        </nav>
      </div>
    </div>
  );
}

export function Pagination({ base, page, hasMore, params }: { base: string; page: number; hasMore: boolean; params?: Record<string, string | undefined> }) {
  if (page <= 1 && !hasMore) return null;
  const q = (p: number) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) if (v) sp.set(k, v);
    sp.set("page", String(p));
    return `${base}?${sp.toString()}`;
  };
  return (
    <div class="pagination">
      {page > 1 ? (
        <a class="btn" href={q(page - 1)}>
          Newer
        </a>
      ) : (
        <span class="btn" aria-disabled="true" style="opacity:.5">
          Newer
        </span>
      )}
      {hasMore ? (
        <a class="btn" href={q(page + 1)}>
          Older
        </a>
      ) : (
        <span class="btn" style="opacity:.5">
          Older
        </span>
      )}
    </div>
  );
}

export function MarkdownEditor({ name, value, placeholder, rows, required }: { name: string; value?: string; placeholder?: string; rows?: number; required?: boolean }) {
  return (
    <div class="md-editor" data-md-editor>
      <div class="write-tabs">
        <button type="button" class="on" data-tab="write">
          Write
        </button>
        <button type="button" data-tab="preview">
          Preview
        </button>
      </div>
      <div class="editor-box">
        <textarea name={name} placeholder={placeholder ?? "Leave a comment (Markdown supported)"} rows={rows ?? 8} required={required}>
          {value ?? ""}
        </textarea>
        <div class="preview markdown-body compact" style="display:none"></div>
      </div>
    </div>
  );
}
