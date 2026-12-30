import { Hono } from "hono";
import type { AppEnv } from "../lib/ctx";
import { api } from "../api";
import { AuthError, resolvePrincipal } from "../lib/auth";

export const mcp = new Hono<AppEnv>();

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Json = Record<string, unknown>;
interface Tool {
  name: string;
  description: string;
  props: Record<string, Json>;
  required?: string[];
  readOnly?: boolean;
  run: (a: Json) => { method: string; path: string; body?: unknown; format?: (r: unknown) => unknown };
}

const S = (description: string, extra: Json = {}) => ({ type: "string", description, ...extra });
const N = (description: string) => ({ type: "integer", description });
const B = (description: string) => ({ type: "boolean", description });
const REPO = S("Repository as owner/name");
const repoPath = (a: Json) => {
  const r = String(a.repo ?? "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(r)) throw new Error("repo must be 'owner/name'");
  return `/repos/${r.split("/").map(encodeURIComponent).join("/")}`;
};
const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? "?" + s : "";
};

interface DiffJson {
  files: { path: string; oldPath?: string; status: string; binary: boolean; collapsed?: string; additions: number; deletions: number; hunks: { header: string; lines: { t: string; s: string }[] }[] }[];
  additions: number;
  deletions: number;
}
function diffText(d: DiffJson | null | undefined, max = 60000): string {
  if (!d) return "";
  let out = `${d.files.length} files changed, ${d.additions} insertions(+), ${d.deletions} deletions(-)\n`;
  for (const f of d.files) {
    out += `\ndiff --git a/${f.oldPath ?? f.path} b/${f.path} (${f.status})\n`;
    if (f.binary) out += "Binary file\n";
    else if (f.collapsed) out += `(${f.collapsed})\n`;
    for (const h of f.hunks) {
      out += h.header + "\n";
      for (const l of h.lines) out += l.t + l.s + "\n";
    }
    if (out.length > max) return out.slice(0, max) + "\n… diff truncated …";
  }
  return out;
}

/** Text files that are not UTF-8 arrive as base64; show them as text (Windows-1252, as in the web view). */
function textContent(r: unknown): unknown {
  const x = r as { encoding?: string; content?: string };
  if (x.encoding !== "base64" || !x.content) return r;
  const bytes = Buffer.from(x.content, "base64");
  return bytes.includes(0) ? r : { ...x, encoding: "windows-1252", content: new TextDecoder("windows-1252").decode(bytes) };
}

const TOOLS: Tool[] = [
  { name: "whoami", description: "Return the authenticated habeGit user.", props: {}, readOnly: true, run: () => ({ method: "GET", path: "/user" }) },
  {
    name: "list_repositories",
    description: "List repositories visible to you (optionally filtered by a search query or owner).",
    props: { query: S("Search text"), owner: S("Owner username") },
    readOnly: true,
    run: (a) => ({ method: "GET", path: "/repos" + qs({ q: a.query, owner: a.owner }) }),
  },
  { name: "get_repository", description: "Repository details incl. clone URL, default branch, visibility, private branch patterns and your permission.", props: { repo: REPO }, required: ["repo"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) }) },
  {
    name: "create_repository",
    description: "Create a new repository owned by you.",
    props: { name: S("Repository name"), description: S("Description"), visibility: S("public or private", { enum: ["public", "private"] }), readme: B("Initialize with README"), default_branch: S("Default branch, e.g. main") },
    required: ["name"],
    run: (a) => ({ method: "POST", path: "/repos", body: a }),
  },
  { name: "list_branches", description: "List branches with last commit info.", props: { repo: REPO }, required: ["repo"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/branches" }) },
  { name: "create_branch", description: "Create a branch from another branch, tag or commit.", props: { repo: REPO, name: S("New branch name"), from: S("Start point (default: default branch)") }, required: ["repo", "name"], run: (a) => ({ method: "POST", path: repoPath(a) + "/branches", body: { name: a.name, from: a.from } }) },
  { name: "list_tags", description: "List tags.", props: { repo: REPO }, required: ["repo"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/tags" }) },
  {
    name: "list_directory",
    description: "List a directory at a ref. Use recursive=true to get every file path in the repository.",
    props: { repo: REPO, ref: S("Branch, tag or commit (default branch if omitted)"), path: S("Directory path, '' for root"), recursive: B("Return all file paths") },
    required: ["repo"],
    readOnly: true,
    run: (a) => ({ method: "GET", path: repoPath(a) + "/tree" + qs({ ref: a.ref, path: a.path, recursive: a.recursive ? 1 : undefined }) }),
  },
  {
    name: "read_file",
    description: "Read a file's content at a ref.",
    props: { repo: REPO, path: S("File path"), ref: S("Branch, tag or commit") },
    required: ["repo", "path"],
    readOnly: true,
    run: (a) => ({ method: "GET", path: repoPath(a) + "/contents" + qs({ ref: a.ref, path: a.path }), format: textContent }),
  },
  { name: "search_code", description: "Case-insensitive substring search over file names and contents.", props: { repo: REPO, query: S("Text to search"), ref: S("Ref") }, required: ["repo", "query"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/search" + qs({ q: a.query, ref: a.ref }) }) },
  {
    name: "list_commits",
    description: "Commit history of a ref, optionally restricted to a path.",
    props: { repo: REPO, ref: S("Ref"), path: S("Only commits touching this path"), limit: N("Max commits (default 30)"), skip: N("Skip N commits") },
    required: ["repo"],
    readOnly: true,
    run: (a) => ({ method: "GET", path: repoPath(a) + "/commits" + qs({ ref: a.ref, path: a.path, limit: a.limit, skip: a.skip }) }),
  },
  {
    name: "get_commit",
    description: "Commit details with unified diff.",
    props: { repo: REPO, sha: S("Commit SHA or ref") },
    required: ["repo", "sha"],
    readOnly: true,
    run: (a) => ({
      method: "GET",
      path: repoPath(a) + "/commits/" + encodeURIComponent(String(a.sha)),
      format: (r) => {
        const x = r as { commit: unknown; diff: DiffJson };
        return { commit: x.commit, diff: diffText(x.diff) };
      },
    }),
  },
  {
    name: "compare",
    description: "Compare two refs: commits in head not in base, ahead/behind counts and the diff from their merge base.",
    props: { repo: REPO, base: S("Base ref"), head: S("Head ref") },
    required: ["repo", "base", "head"],
    readOnly: true,
    run: (a) => ({
      method: "GET",
      path: repoPath(a) + "/compare" + qs({ base: a.base, head: a.head }),
      format: (r) => {
        const x = r as { diff: DiffJson; commits: unknown[]; ahead: number; behind: number; mergeBase: string };
        return { merge_base: x.mergeBase, ahead: x.ahead, behind: x.behind, commits: x.commits, diff: diffText(x.diff) };
      },
    }),
  },
  {
    name: "commit_files",
    description: "Create a commit on a branch that adds, updates, moves or deletes files (no local clone needed). Creates the branch from create_branch_from (or the default branch) if it doesn't exist.",
    props: {
      repo: REPO,
      branch: S("Target branch"),
      message: S("Commit message"),
      files: { type: "array", description: "Changes", items: { type: "object", properties: { path: S("File path"), content: S("New UTF-8 content"), delete: B("Delete this file"), from_path: S("Move/rename from this path") }, required: ["path"] } },
      create_branch_from: S("Start point when creating the branch"),
    },
    required: ["repo", "branch", "message", "files"],
    run: (a) => ({ method: "PUT", path: repoPath(a) + "/contents", body: { branch: a.branch, message: a.message, files: a.files, create_branch_from: a.create_branch_from } }),
  },
  {
    name: "list_issues",
    description: "List/search issues in a repository (or across all your repositories if repo is omitted).",
    props: {
      repo: S("owner/name (omit for all repositories)"),
      state: S("open, closed or all", { enum: ["open", "closed", "all"] }),
      label: S("Label name"),
      milestone: S("Milestone id or 'none'"),
      assignee: S("Username or 'none'"),
      status: S("Board status", { enum: ["backlog", "todo", "in_progress", "in_review", "done"] }),
      query: S("Text search or #number"),
      sort: S("created, updated, priority or due"),
      limit: N("Max results (default 50)"),
    },
    readOnly: true,
    run: (a) => ({ method: "GET", path: (a.repo ? repoPath(a) : "") + "/issues" + qs({ state: a.state, label: a.label, milestone: a.milestone, assignee: a.assignee, status: a.status, q: a.query, sort: a.sort, limit: a.limit }) }),
  },
  { name: "get_issue", description: "Get an issue with its full timeline (comments and events).", props: { repo: REPO, number: N("Issue number") }, required: ["repo", "number"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/issues/" + Number(a.number) }) },
  {
    name: "create_issue",
    description: "Open a new issue.",
    props: {
      repo: REPO,
      title: S("Title"),
      body: S("Markdown body"),
      labels: { type: "array", items: { type: "string" }, description: "Label names" },
      assignee: S("Username"),
      milestone: N("Milestone id"),
      status: S("backlog, todo, in_progress, in_review or done"),
      priority: S("none, low, medium, high or urgent"),
      start_date: S("YYYY-MM-DD"),
      due_date: S("YYYY-MM-DD"),
      estimate: N("Story points"),
    },
    required: ["repo", "title"],
    run: (a) => ({ method: "POST", path: repoPath(a) + "/issues", body: a }),
  },
  {
    name: "update_issue",
    description: "Update an issue: title, body, state (open/closed), board status, labels (replaces the set), assignee, milestone, priority, dates, estimate.",
    props: {
      repo: REPO,
      number: N("Issue number"),
      title: S("Title"),
      body: S("Body"),
      state: S("open or closed"),
      state_reason: S("completed or not_planned"),
      status: S("backlog, todo, in_progress, in_review or done"),
      labels: { type: "array", items: { type: "string" } },
      assignee: S("Username ('' to unassign)"),
      milestone: N("Milestone id (0 to clear)"),
      priority: S("none, low, medium, high, urgent"),
      start_date: S("YYYY-MM-DD"),
      due_date: S("YYYY-MM-DD"),
      estimate: N("Story points"),
    },
    required: ["repo", "number"],
    run: (a) => {
      const { repo, number, ...rest } = a;
      void repo;
      return { method: "PATCH", path: repoPath(a) + "/issues/" + Number(number), body: rest };
    },
  },
  { name: "comment_issue", description: "Add a comment to an issue.", props: { repo: REPO, number: N("Issue number"), body: S("Markdown") }, required: ["repo", "number", "body"], run: (a) => ({ method: "POST", path: repoPath(a) + `/issues/${Number(a.number)}/comments`, body: { body: a.body } }) },
  { name: "list_labels", description: "List labels.", props: { repo: REPO }, required: ["repo"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/labels" }) },
  { name: "create_label", description: "Create or update a label.", props: { repo: REPO, name: S("Name"), color: S("#rrggbb"), description: S("Description") }, required: ["repo", "name"], run: (a) => ({ method: "POST", path: repoPath(a) + "/labels", body: { name: a.name, color: a.color, description: a.description } }) },
  { name: "list_milestones", description: "List milestones with progress.", props: { repo: REPO, state: S("open, closed or all") }, required: ["repo"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/milestones" + qs({ state: a.state }) }) },
  {
    name: "create_milestone",
    description: "Create a milestone (shown on the roadmap).",
    props: { repo: REPO, title: S("Title"), description: S("Markdown"), start_date: S("YYYY-MM-DD"), due_date: S("YYYY-MM-DD") },
    required: ["repo", "title"],
    run: (a) => ({ method: "POST", path: repoPath(a) + "/milestones", body: a }),
  },
  {
    name: "update_milestone",
    description: "Update a milestone.",
    props: { repo: REPO, id: N("Milestone id"), title: S("Title"), description: S("Markdown"), start_date: S("YYYY-MM-DD"), due_date: S("YYYY-MM-DD"), state: S("open or closed") },
    required: ["repo", "id"],
    run: (a) => {
      const { repo, id, ...rest } = a;
      void repo;
      return { method: "PATCH", path: repoPath(a) + "/milestones/" + Number(id), body: rest };
    },
  },
  { name: "get_roadmap", description: "Roadmap data: milestones with dates/progress and scheduled issues. Omit repo for all repositories.", props: { repo: S("owner/name (optional)") }, readOnly: true, run: (a) => ({ method: "GET", path: a.repo ? repoPath(a) + "/roadmap" : "/roadmap" }) },
  { name: "list_merge_requests", description: "List merge requests.", props: { repo: REPO, state: S("open, merged, closed or all") }, required: ["repo"], readOnly: true, run: (a) => ({ method: "GET", path: repoPath(a) + "/merge_requests" + qs({ state: a.state }) }) },
  {
    name: "get_merge_request",
    description: "Merge request with commits, mergeability (conflicts), timeline (incl. inline review comments) and optionally the unified diff.",
    props: { repo: REPO, number: N("MR number"), include_diff: B("Include the diff (default true)") },
    required: ["repo", "number"],
    readOnly: true,
    run: (a) => ({
      method: "GET",
      path: repoPath(a) + `/merge_requests/${Number(a.number)}` + qs({ diff: a.include_diff === false ? 0 : undefined }),
      format: (r) => {
        const x = r as Json & { diff?: DiffJson };
        return { ...x, diff: x.diff ? diffText(x.diff) : undefined };
      },
    }),
  },
  {
    name: "create_merge_request",
    description: "Open a merge request from a pushed branch. Mention 'Closes #N' in the body to close issues on merge.",
    props: { repo: REPO, source_branch: S("Branch with the changes"), target_branch: S("Target (default branch if omitted)"), title: S("Title"), body: S("Markdown description"), draft: B("Open as draft") },
    required: ["repo", "source_branch", "title"],
    run: (a) => ({ method: "POST", path: repoPath(a) + "/merge_requests", body: a }),
  },
  {
    name: "update_merge_request",
    description: "Edit a merge request: title, body, state (open/closed), draft flag, target branch.",
    props: { repo: REPO, number: N("MR number"), title: S("Title"), body: S("Body"), state: S("open or closed"), draft: B("Draft"), target_branch: S("Target branch") },
    required: ["repo", "number"],
    run: (a) => {
      const { repo, number, ...rest } = a;
      void repo;
      return { method: "PATCH", path: repoPath(a) + `/merge_requests/${Number(number)}`, body: rest };
    },
  },
  {
    name: "comment_merge_request",
    description: "Comment on a merge request; give path+line (and side old/new) for an inline review comment.",
    props: { repo: REPO, number: N("MR number"), body: S("Markdown"), path: S("File path for inline comment"), line: N("Line number"), side: S("new (default) or old") },
    required: ["repo", "number", "body"],
    run: (a) => ({ method: "POST", path: repoPath(a) + `/merge_requests/${Number(a.number)}/comments`, body: { body: a.body, path: a.path, line: a.line, side: a.side } }),
  },
  {
    name: "merge_merge_request",
    description: "Merge an open merge request.",
    props: { repo: REPO, number: N("MR number"), method: S("merge, squash or ff"), message: S("Custom commit message"), delete_branch: B("Delete source branch after merge") },
    required: ["repo", "number"],
    run: (a) => ({ method: "POST", path: repoPath(a) + `/merge_requests/${Number(a.number)}/merge`, body: { method: a.method, message: a.message, delete_branch: a.delete_branch } }),
  },
];

const INSTRUCTIONS = `habeGit is a self-hosted git forge (git over HTTPS, issues, board, roadmap, merge requests).
Repositories are addressed as "owner/name". Clone URL: <server>/git/<owner>/<name>.git (token as password).
Workflow: create a branch, commit (git push or commit_files), then create_merge_request. 'Closes #N' in an MR body or 'Fixes #N' in a commit on the default branch closes issues.
'git push -o mr.create [-o mr.target=main] [-o mr.title=...]' opens a merge request from the command line.
Issue board statuses: backlog, todo, in_progress, in_review, done. Roadmap = milestones (start/due dates) + scheduled issues.`;

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

mcp.get("/", (c) => c.json(rpcError(null, -32000, "SSE streams are not supported; use POST"), 405, { allow: "POST" }));
mcp.delete("/", (c) => c.body(null, 405));

mcp.post("/", async (c) => {
  let p;
  try {
    // MCP clients authenticate with a token; the browser's Access cookie is ignored so other sites cannot
    // drive these tools with a visitor's session (CSRF)
    p = await resolvePrincipal(c.env, c.req.raw, { cookie: false });
    c.set("p", p);
  } catch (e) {
    if (e instanceof AuthError) return c.json(rpcError(null, -32001, e.message), 401, { "www-authenticate": 'Bearer realm="habegit"' });
    throw e;
  }
  if (!p.user) return c.json(rpcError(null, -32001, "Authentication required: send 'Authorization: Bearer <habeGit token>'"), 401, { "www-authenticate": 'Bearer realm="habegit"' });
  let msg: unknown;
  try {
    msg = await c.req.json();
  } catch {
    return c.json(rpcError(null, -32700, "Parse error"), 400);
  }
  const handle = async (m: Json): Promise<Json | null> => {
    if (typeof m !== "object" || m === null) return rpcError(null, -32600, "Invalid Request");
    const id = m.id;
    const method = String(m.method ?? "");
    const params = (m.params ?? {}) as Json;
    if (id === undefined || id === null) return null; // notification
    switch (method) {
      case "initialize": {
        const requested = String(params.protocolVersion ?? "");
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[1],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "habegit", title: "habeGit", version: "1.0.0" },
            instructions: INSTRUCTIONS.replace("<server>", c.env.PUBLIC_URL),
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOLS.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: { type: "object", properties: t.props, required: t.required ?? [], additionalProperties: false },
              annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false, openWorldHint: false },
            })),
          },
        };
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
        const args = (params.arguments ?? {}) as Json;
        const missing = (tool.required ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
        const unknown = Object.keys(args).filter((k) => !(k in tool.props));
        if (missing.length || unknown.length) {
          const msg = [missing.length ? `missing required argument(s): ${missing.join(", ")}` : "", unknown.length ? `unknown argument(s): ${unknown.join(", ")}` : ""].filter(Boolean).join("; ");
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${msg}. Arguments for ${tool.name}: ${Object.keys(tool.props).join(", ")}` }], isError: true } };
        }
        try {
          const spec = tool.run(args);
          const headers: Record<string, string> = { "content-type": "application/json", "x-habegit-csrf": "1" };
          const auth = c.req.header("authorization");
          if (auth) headers.authorization = auth;
          const xtok = c.req.header("x-habegit-token");
          if (xtok) headers["x-habegit-token"] = xtok;
          const jwt = c.req.header("cf-access-jwt-assertion");
          if (jwt) headers["cf-access-jwt-assertion"] = jwt;
          const res = await api.request(
            spec.path,
            { method: spec.method, headers, body: spec.body !== undefined ? JSON.stringify(spec.body) : undefined },
            c.env,
            c.executionCtx,
          );
          const text = await res.text();
          let data: unknown = text;
          try {
            data = text ? JSON.parse(text) : { ok: true };
          } catch {}
          if (!res.ok) return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error ${res.status}: ${(data as Json)?.error ?? text}` }], isError: true } };
          if (spec.format) data = spec.format(data);
          let out = typeof data === "string" ? data : JSON.stringify(data, null, 1);
          if (out.length > 120000) out = out.slice(0, 120000) + "\n… output truncated …";
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: out }] } };
        } catch (e) {
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true } };
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  };
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => handle(m as Json)))).filter(Boolean);
    return out.length ? c.json(out) : c.body(null, 202);
  }
  const r = await handle(msg as Json);
  if (!r) return c.body(null, 202);
  return c.json(r);
});
