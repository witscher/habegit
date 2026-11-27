// githab CLI — talks to the githab REST API. Zero dependencies (Node 18+).
"use strict";
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const URL_ = (process.env.GITHAB_URL || "https://githab.davebuilds.net").replace(/\/+$/, "");
const HOST = new URL(URL_).host;
function token() {
  if (process.env.GITHAB_TOKEN) return process.env.GITHAB_TOKEN;
  if (process.env.GITHAB_PAT) return process.env.GITHAB_PAT;
  try {
    return fs.readFileSync(path.join(os.homedir(), ".config/githab/token"), "utf8").trim();
  } catch {
    return "";
  }
}

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) opt[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) opt[k] = argv[++i];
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

function sh(cmd) {
  try {
    return execSync(cmd, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}

function currentRepo(opt) {
  if (opt.repo) return opt.repo;
  const origin = sh("git remote get-url origin");
  const m = new RegExp(`${HOST.replace(/\./g, "\\.")}/git/([^/]+/[^/]+?)(?:\\.git)?$`).exec(origin);
  if (m) return m[1];
  throw new Error("Not inside a githab clone — pass --repo owner/name");
}
const enc = (r) => r.split("/").map(encodeURIComponent).join("/");
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

function issueLine(i) {
  const labels = (i.labels || []).length ? ` [${i.labels.join(", ")}]` : "";
  const repo = i.repository ? i.repository + " " : "";
  return `${repo}#${i.number}\t${i.state}/${i.status}\t${i.priority !== "none" ? i.priority + "\t" : ""}${i.title}${labels}${i.assignee ? " @" + i.assignee : ""}`;
}

const HELP = `githab — CLI for ${URL_}

Usage: githab <command> [args] [--repo owner/name] [--json]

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
  api <METHOD> <path> [json-body]      raw API call, e.g. githab api GET /repos

Repository defaults to the githab 'origin' remote of the current directory.
Auth: GITHAB_TOKEN (or ~/.config/githab/token). Server: GITHAB_URL.`;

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
    case "whoami":
      return out(await api("GET", "/user"));
    case "repos": {
      const r = await api("GET", "/repos" + (pos[0] ? "?q=" + encodeURIComponent(pos[0]) : ""));
      return json ? out(r) : out(r.map((x) => `${x.full_name}\t${x.visibility}\t${x.default_branch}\t${x.description || ""}`).join("\n") || "(none)");
    }
    case "repo": {
      if (pos[0] !== "create" || !pos[1]) throw new Error("usage: githab repo create <name>");
      return out(await api("POST", "/repos", { name: pos[1], visibility: opt.public ? "public" : "private", description: opt.description, readme: !!opt.readme }));
    }
    case "clone": {
      if (!pos[0]) throw new Error("usage: githab clone owner/name [dir]");
      const dir = pos[1] || pos[0].split("/")[1];
      const t = token();
      const helper = path.join(__dirname, "git-credential-githab.sh");
      const cfg = t ? `-c credential.${URL_}.helper= -c credential.${URL_}.helper='!"${helper}"' -c http.proactiveAuth=basic` : "";
      execSync(`git ${cfg} clone ${URL_}/git/${pos[0]}.git "${dir}"`, { stdio: "inherit" });
      if (t) {
        execSync(`git -C "${dir}" config credential.${URL_}.helper '!"${helper}"'`);
        // send credentials up front so private branches of public repos are visible (git >= 2.46)
        execSync(`git -C "${dir}" config http.proactiveAuth basic`);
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
        for (const t of i.timeline) s += t.kind === "comment" ? `\n--- ${t.author} (${t.created_at}):\n${t.body}\n` : `\n· ${t.author || "githab"} ${JSON.stringify(t.event)}`;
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
        const source = opt.source || sh("git rev-parse --abbrev-ref HEAD");
        if (!source || source === "HEAD") throw new Error("cannot determine the current branch; pass --source");
        if (!opt.source && !opt["no-push"]) execSync(`git push -u origin ${source}`, { stdio: "inherit" });
        let title = opt.title;
        if (!title) title = sh(`git log -1 --format=%s ${source}`) || source;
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
      if (pos[0] !== "create") throw new Error("usage: githab milestone create --title t");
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
      throw new Error(`unknown command '${cmd}' — run 'githab help'`);
  }
}

main().catch((e) => {
  console.error("githab: " + e.message);
  process.exit(1);
});
