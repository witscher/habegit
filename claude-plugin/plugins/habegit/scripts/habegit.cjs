// habegit CLI — talks to the habegit REST API. Zero dependencies (Node 18+).
"use strict";
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const URL_ = (process.env.HABEGIT_URL || "https://habegit.davebuilds.net").replace(/\/+$/, "");
const HOST = new URL(URL_).host;
const CONF_DIR = path.join(os.homedir(), ".config/habegit");
const TOKEN_FILE = path.join(CONF_DIR, "token");
const GIT_INCLUDE = path.join(CONF_DIR, "gitconfig");
const PENDING_FILE = path.join(CONF_DIR, "pending.json");
function token() {
  if (process.env.HABEGIT_TOKEN) return process.env.HABEGIT_TOKEN;
  if (process.env.HABEGIT_PAT) return process.env.HABEGIT_PAT;
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

// ------------------------------------------------------------------ device login
function writePrivate(file, content) {
  fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Store the token and point git at it via an include file (token sent proactively → private branches visible). */
function installToken(tok) {
  writePrivate(TOKEN_FILE, tok + "\n");
  writePrivate(GIT_INCLUDE, `[http "${URL_}/"]\n\textraHeader = X-Habegit-Token: ${tok}\n`);
  const includes = git(["config", "--global", "--get-all", "include.path"]).split("\n");
  if (!includes.includes(GIT_INCLUDE)) execFileSync("git", ["config", "--global", "--add", "include.path", GIT_INCLUDE]);
}

function openBrowser(link) {
  if (process.env.CLAUDE_CODE_REMOTE === "true" || process.env.SSH_CONNECTION) return false;
  if (!/^https?:\/\/[^\s"'<>^&|]+$/.test(link)) return false;
  const [cmd, args] = process.platform === "darwin" ? ["open", [link]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", link]] : ["xdg-open", [link]];
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function postForm(p, body) {
  const r = await fetch(URL_ + "/api/v1" + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  let data = {};
  try {
    data = await r.json();
  } catch {}
  return { status: r.status, data };
}

async function loginStart(opt) {
  const { status, data } = await postForm("/auth/device", { client_name: opt.client || process.env.HABEGIT_CLIENT || "Claude Code", hostname: os.hostname().split(".")[0], scope: opt.scope || "write" });
  if (status !== 200) throw new Error(`could not start sign-in (${status}): ${data.error_description || data.error || "unknown error"}`);
  writePrivate(PENDING_FILE, JSON.stringify({ device_code: data.device_code, interval: data.interval, expires_at: Date.now() + data.expires_in * 1000 }));
  const opened = opt["no-browser"] ? false : openBrowser(data.verification_uri_complete);
  console.log(`CODE: ${data.user_code}\nLINK: ${data.verification_uri_complete}\n${opened ? "Opened the browser. " : "Open the link in a browser (any device). "}Approve the code there; it expires in ${Math.round(data.expires_in / 60)} minutes.`);
}

async function loginWait() {
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
  } catch {
    throw new Error("no sign-in in progress — run 'habegit login --start' first");
  }
  let interval = (pending.interval || 3) * 1000;
  while (Date.now() < pending.expires_at + 5000) {
    const { data } = await postForm("/auth/device/token", { device_code: pending.device_code });
    if (data.access_token) {
      installToken(data.access_token);
      fs.rmSync(PENDING_FILE, { force: true });
      console.log(`Signed in to ${URL_} as ${data.user.username} (scope ${data.scope}). Token stored in ${TOKEN_FILE}; git is configured.`);
      return;
    }
    if (data.error === "slow_down") interval += 2000;
    else if (data.error !== "authorization_pending") {
      fs.rmSync(PENDING_FILE, { force: true });
      throw new Error(data.error === "access_denied" ? "the request was denied in the browser" : `sign-in failed: ${data.error_description || data.error || "unknown error"}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  fs.rmSync(PENDING_FILE, { force: true });
  throw new Error("the code expired — run 'habegit login' again");
}

// options without a value: they must not swallow the argument after them ("repo create --public name")
const FLAGS = new Set(["json", "public", "readme", "wait", "no-browser", "all-repos", "diff", "draft", "no-push", "delete-branch"]);

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (eq >= 0) opt[k] = a.slice(eq + 1);
      else if (!FLAGS.has(k) && i + 1 < argv.length && !argv[i + 1].startsWith("--")) opt[k] = argv[++i];
      else opt[k] = true;
      if (["label", "file"].includes(k)) (opt[k + "s"] = opt[k + "s"] || []).push(opt[k]);
    } else pos.push(a);
  }
  return { pos, opt };
}

async function api(method, p, body) {
  const headers = { accept: "application/json" };
  const t = token();
  if (t) headers.authorization = "Bearer " + t;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(URL_ + "/api/v1" + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  if (!r.ok) {
    const msg = (data && data.error) || text || r.statusText;
    throw new Error(`${method} ${p} → ${r.status}: ${msg}`);
  }
  return data;
}

/** Run git without a shell (arguments such as branch names are passed as they are). */
function git(args) {
  try {
    return execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}

function currentRepo(opt) {
  if (opt.repo) return opt.repo;
  const origin = git(["remote", "get-url", "origin"]);
  const m = new RegExp(`${HOST.replace(/\./g, "\\.")}/git/([^/]+/[^/]+?)(?:\\.git)?$`).exec(origin);
  if (m) return m[1];
  throw new Error("Not inside a habegit clone — pass --repo owner/name");
}
const enc = (r) => r.split("/").map(encodeURIComponent).join("/");
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

function issueLine(i) {
  const labels = (i.labels || []).length ? ` [${i.labels.join(", ")}]` : "";
  const repo = i.repository ? i.repository + " " : "";
  return `${repo}#${i.number}\t${i.state}/${i.status}\t${i.priority !== "none" ? i.priority + "\t" : ""}${i.title}${labels}${i.assignee ? " @" + i.assignee : ""}`;
}

const HELP = `habegit — CLI for ${URL_}

Usage: habegit <command> [args] [--repo owner/name] [--json]

  login [--scope read|write|admin] [--no-browser] [--client name]
                                       sign in through the browser (device code); stores the token
                                       and configures git. Agents: run 'login --start', show CODE/LINK
                                       to the user, then 'login --wait' (blocks up to 10 minutes)
  logout                               revoke this machine's token and remove the local config
  status                               show server, token and git configuration state
  whoami                               show the authenticated user
  repos [query]                        list repositories
  repo create <name> [--public] [--description d] [--readme]
  clone <owner/name> [dir]             git clone with credentials configured
  branches                             list branches

  issues [--state open|closed|all] [--assignee me|user] [--label l] [--status s] [--q text] [--all-repos]
  issue <n>                            show an issue with its timeline
  issue create --title t [--body b] [--label l ...] [--assignee u] [--milestone id] [--priority p] [--status s] [--due YYYY-MM-DD]
  issue comment <n> --body b
  issue close <n> [--reason completed|not_planned] | issue reopen <n>
  issue status <n> <backlog|todo|in_progress|in_review|done>
  issue edit <n> [--title] [--body] [--assignee] [--priority] [--milestone] [--due] [--start] [--label l ...]

  mrs [--state open|merged|closed|all] list merge requests
  mr <n> [--diff]                      show a merge request
  mr create [--title t] [--body b] [--target branch] [--source branch] [--draft]   (source defaults to the current branch; pushes it first)
  mr comment <n> --body b [--path p --line n]
  mr merge <n> [--method merge|squash|ff] [--delete-branch]
  mr close <n>

  milestones                           list milestones
  milestone create --title t [--start YYYY-MM-DD] [--due YYYY-MM-DD] [--description d]
  roadmap [--all-repos]                milestones + scheduled issues
  api <METHOD> <path> [json-body]      raw API call, e.g. habegit api GET /repos

Repository defaults to the habegit 'origin' remote of the current directory.
Auth: HABEGIT_TOKEN or ~/.config/habegit/token (written by 'habegit login'). Server: HABEGIT_URL.`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opt } = parseArgs(rest);
  const json = !!opt.json;
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return out(HELP);
    case "login": {
      if (opt.wait) return loginWait();
      await loginStart(opt);
      if (opt.start) return;
      return loginWait();
    }
    case "logout": {
      if (token()) {
        try {
          await api("DELETE", "/user/token");
          console.log("Token revoked on the server.");
        } catch (e) {
          console.log("Could not revoke the token on the server: " + e.message);
        }
      }
      for (const f of [TOKEN_FILE, GIT_INCLUDE, PENDING_FILE]) fs.rmSync(f, { force: true });
      git(["config", "--global", "--unset-all", "include.path", GIT_INCLUDE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")]);
      return out("Signed out: removed ~/.config/habegit/{token,gitconfig} and the git include.");
    }
    case "status": {
      const lines = [`server   ${URL_}`];
      try {
        const r = await fetch(URL_ + "/healthz");
        lines.push(`reach    ${r.status === 200 ? "ok" : "HTTP " + r.status}`);
      } catch (e) {
        lines.push(`reach    FAILED (${e.cause?.code || e.message}) — host blocked or offline`);
      }
      const src = process.env.HABEGIT_TOKEN ? "HABEGIT_TOKEN" : process.env.HABEGIT_PAT ? "HABEGIT_PAT" : fs.existsSync(TOKEN_FILE) ? TOKEN_FILE : null;
      lines.push(`token    ${src ? "from " + src : "none — run 'habegit login'"}`);
      if (src) {
        try {
          const u = await api("GET", "/user");
          lines.push(`user     ${u.username} (scope ${u.token_scope})`);
        } catch (e) {
          lines.push(`user     token rejected: ${e.message}`);
        }
      }
      const inc = git(["config", "--global", "--get-all", "include.path"]).split("\n").includes(GIT_INCLUDE);
      const hdr = git(["config", "--global", "--get-urlmatch", "http.extraHeader", `${URL_}/git/x/y.git`]);
      lines.push(`git      ${inc ? "include " + GIT_INCLUDE : hdr ? "extraHeader set" : "not configured (private repos/branches need it)"}`);
      return out(lines.join("\n"));
    }
    case "whoami":
      return out(await api("GET", "/user"));
    case "repos": {
      const r = await api("GET", "/repos" + (pos[0] ? "?q=" + encodeURIComponent(pos[0]) : ""));
      return json ? out(r) : out(r.map((x) => `${x.full_name}\t${x.visibility}\t${x.default_branch}\t${x.description || ""}`).join("\n") || "(none)");
    }
    case "repo": {
      if (pos[0] !== "create" || !pos[1]) throw new Error("usage: habegit repo create <name>");
      return out(await api("POST", "/repos", { name: pos[1], visibility: opt.public ? "public" : "private", description: opt.description, readme: !!opt.readme }));
    }
    case "clone": {
      if (!pos[0]) throw new Error("usage: habegit clone owner/name [dir]");
      const dir = pos[1] || pos[0].split("/")[1];
      const t = git(["config", "--global", "--get-all", "include.path"]).split("\n").includes(GIT_INCLUDE) ? "" : token();
      const helper = path.join(__dirname, "git-credential-habegit.sh");
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pos[0]) || dir.startsWith("-")) throw new Error("usage: habegit clone owner/name [dir]");
      const cfg = t ? ["-c", `credential.${URL_}.helper=`, "-c", `credential.${URL_}.helper=!"${helper}"`, "-c", "http.proactiveAuth=basic"] : [];
      execFileSync("git", [...cfg, "clone", `${URL_}/git/${pos[0]}.git`, dir], { stdio: "inherit" });
      if (t) {
        execFileSync("git", ["-C", dir, "config", `credential.${URL_}.helper`, `!"${helper}"`]);
        // send credentials up front so private branches of public repos are visible (git >= 2.46)
        execFileSync("git", ["-C", dir, "config", "http.proactiveAuth", "basic"]);
      }
      return;
    }
    case "branches": {
      const r = await api("GET", `/repos/${enc(currentRepo(opt))}/branches`);
      return json ? out(r) : out(r.map((b) => `${b.default ? "* " : "  "}${b.name}\t${b.oid.slice(0, 8)}\t${b.summary}${b.private ? "\t(private)" : ""}`).join("\n"));
    }
    case "issues": {
      const q = new URLSearchParams();
      for (const k of ["state", "label", "status", "milestone", "sort", "limit"]) if (opt[k]) q.set(k, opt[k]);
      if (opt.q) q.set("q", opt.q);
      if (opt.assignee) q.set("assignee", opt.assignee === "me" ? (await api("GET", "/user")).username : opt.assignee);
      const p = opt["all-repos"] ? "/issues" : `/repos/${enc(currentRepo(opt))}/issues`;
      const r = await api("GET", `${p}?${q}`);
      return json ? out(r) : out(r.issues.map(issueLine).join("\n") || "(no issues)");
    }
    case "issue": {
      const repo = () => enc(currentRepo(opt));
      const sub = pos[0];
      if (/^\d+$/.test(sub || "")) {
        const i = await api("GET", `/repos/${repo()}/issues/${sub}`);
        if (json) return out(i);
        let s = `#${i.number} ${i.title}\n${i.state} · status ${i.status} · priority ${i.priority}${i.assignee ? " · @" + i.assignee : ""}${i.milestone ? " · milestone " + i.milestone.title : ""}${i.due_date ? " · due " + i.due_date : ""}\nlabels: ${i.labels.join(", ") || "-"}\n\n${i.body || "(no description)"}\n`;
        for (const t of i.timeline) s += t.kind === "comment" ? `\n--- ${t.author} (${t.created_at}):\n${t.body}\n` : `\n· ${t.author || "habegit"} ${JSON.stringify(t.event)}`;
        return out(s);
      }
      const n = pos[1];
      if (sub === "create") {
        if (!opt.title) throw new Error("--title is required");
        const r = await api("POST", `/repos/${repo()}/issues`, { title: opt.title, body: opt.body, labels: opt.labels, assignee: opt.assignee, milestone: opt.milestone ? Number(opt.milestone) : undefined, priority: opt.priority, status: opt.status, due_date: opt.due, start_date: opt.start });
        return json ? out(r) : out(`created #${r.number}: ${URL_}/${currentRepo(opt)}/issues/${r.number}`);
      }
      if (sub === "comment") return out(await api("POST", `/repos/${repo()}/issues/${n}/comments`, { body: opt.body || pos.slice(2).join(" ") }));
      if (sub === "close") return out(issueLine(await api("PATCH", `/repos/${repo()}/issues/${n}`, { state: "closed", state_reason: opt.reason || "completed" })));
      if (sub === "reopen") return out(issueLine(await api("PATCH", `/repos/${repo()}/issues/${n}`, { state: "open" })));
      if (sub === "status") return out(issueLine(await api("PATCH", `/repos/${repo()}/issues/${n}`, { status: pos[2] })));
      if (sub === "edit") {
        const b = {};
        for (const [k, f] of [["title", "title"], ["body", "body"], ["assignee", "assignee"], ["priority", "priority"], ["due", "due_date"], ["start", "start_date"], ["status", "status"]]) if (opt[k] !== undefined) b[f] = opt[k];
        if (opt.milestone !== undefined) b.milestone = Number(opt.milestone) || null;
        if (opt.labels) b.labels = opt.labels;
        return out(issueLine(await api("PATCH", `/repos/${repo()}/issues/${n}`, b)));
      }
      throw new Error("unknown issue subcommand");
    }
    case "mrs": {
      const r = await api("GET", `/repos/${enc(currentRepo(opt))}/merge_requests?state=${opt.state || "open"}`);
      return json ? out(r) : out(r.merge_requests.map((m) => `!${m.number}\t${m.state}${m.draft ? "(draft)" : ""}\t${m.source_branch} → ${m.target_branch}\t${m.title}`).join("\n") || "(none)");
    }
    case "mr": {
      const repo = () => enc(currentRepo(opt));
      const sub = pos[0];
      if (/^\d+$/.test(sub || "")) {
        const m = await api("GET", `/repos/${repo()}/merge_requests/${sub}${opt.diff ? "" : "?diff=0"}`);
        if (json) return out(m);
        let s = `!${m.number} ${m.title}\n${m.state}${m.draft ? " (draft)" : ""} · ${m.source_branch} → ${m.target_branch} · ${m.web_url}\n`;
        if (m.mergeability) s += `mergeable: ${m.mergeability.canMerge}${m.mergeability.conflicts.length ? " · conflicts: " + m.mergeability.conflicts.join(", ") : ""}\n`;
        s += `\n${m.body || "(no description)"}\n\ncommits:\n${m.commits.map((c) => `  ${c.oid.slice(0, 8)} ${c.summary}`).join("\n")}\n`;
        for (const t of m.timeline) if (t.kind === "comment") s += `\n--- ${t.author}${t.path ? ` on ${t.path}:${t.line}` : ""}:\n${t.body}\n`;
        if (opt.diff && m.diff) for (const f of m.diff.files) {
          s += `\ndiff ${f.path} (${f.status})\n`;
          for (const h of f.hunks) {
            s += h.header + "\n";
            for (const l of h.lines) s += l.t + l.s + "\n";
          }
        }
        return out(s);
      }
      const n = pos[1];
      if (sub === "create") {
        const source = opt.source || git(["rev-parse", "--abbrev-ref", "HEAD"]);
        if (!source || source === "HEAD") throw new Error("cannot determine the current branch; pass --source");
        if (source.startsWith("-")) throw new Error(`invalid branch name: ${source}`);
        if (!opt.source && !opt["no-push"]) execFileSync("git", ["push", "-u", "origin", source], { stdio: "inherit" });
        let title = opt.title;
        if (!title) title = git(["log", "-1", "--format=%s", source, "--"]) || source;
        const r = await api("POST", `/repos/${repo()}/merge_requests`, { source_branch: source, target_branch: opt.target, title, body: opt.body, draft: !!opt.draft });
        return json ? out(r) : out(`created !${r.number}: ${r.web_url}`);
      }
      if (sub === "comment") return out(await api("POST", `/repos/${repo()}/merge_requests/${n}/comments`, { body: opt.body, path: opt.path, line: opt.line ? Number(opt.line) : undefined }));
      if (sub === "merge") return out(await api("POST", `/repos/${repo()}/merge_requests/${n}/merge`, { method: opt.method || "merge", delete_branch: !!opt["delete-branch"] }));
      if (sub === "close") return out(await api("PATCH", `/repos/${repo()}/merge_requests/${n}`, { state: "closed" }));
      throw new Error("unknown mr subcommand");
    }
    case "milestones": {
      const r = await api("GET", `/repos/${enc(currentRepo(opt))}/milestones`);
      return json ? out(r) : out(r.map((m) => `${m.id}\t${m.state}\t${m.start_date || "-"} → ${m.due_date || "-"}\t${m.closed_issues}/${m.open_issues + m.closed_issues} done\t${m.title}`).join("\n") || "(none)");
    }
    case "milestone": {
      if (pos[0] !== "create") throw new Error("usage: habegit milestone create --title t");
      return out(await api("POST", `/repos/${enc(currentRepo(opt))}/milestones`, { title: opt.title, description: opt.description, start_date: opt.start, due_date: opt.due }));
    }
    case "roadmap": {
      const r = await api("GET", opt["all-repos"] ? "/roadmap" : `/repos/${enc(currentRepo(opt))}/roadmap`);
      if (json) return out(r);
      let s = "";
      for (const m of r.milestones) {
        s += `◆ ${m.repo_owner}/${m.repo_name} · ${m.title} (${m.start_date || "?"} → ${m.due_date || "?"}, ${m.closed_issues}/${m.open_issues + m.closed_issues} done, ${m.state})\n`;
        for (const i of r.issues.filter((x) => x.milestone && x.milestone.id === m.id)) s += `    ${issueLine(i)}${i.start_date || i.due_date ? `  [${i.start_date || ""} → ${i.due_date || ""}]` : ""}\n`;
      }
      const loose = r.issues.filter((x) => !x.milestone);
      if (loose.length) s += "◆ (no milestone)\n" + loose.map((i) => "    " + issueLine(i)).join("\n") + "\n";
      return out(s || "(nothing scheduled)");
    }
    case "api": {
      const [method, p, body] = pos;
      return out(await api((method || "GET").toUpperCase(), p || "/user", body ? JSON.parse(body) : undefined));
    }
    default:
      throw new Error(`unknown command '${cmd}' — run 'habegit help'`);
  }
}

main().catch((e) => {
  console.error("habegit: " + e.message);
  process.exit(1);
});
