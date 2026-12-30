import type { Env } from "../env";

export interface User {
  id: string;
  username: string;
  email: string | null;
  display_name: string | null;
  is_admin: number;
  is_service: number;
  created_at: number;
}

export interface Repo {
  id: string;
  owner_id: string;
  owner: string; // username (joined)
  name: string;
  description: string;
  visibility: "public" | "private";
  default_branch: string;
  private_branches: string; // JSON array
  archived: number;
  lfs_enabled: number;
  mirror_url: string | null;
  mirror_auth: string | null;
  mirror_private: number;
  mirror_status: string | null;
  mirror_at: number | null;
  import_status: string | null;
  import_error: string | null;
  created_at: number;
  updated_at: number;
  pushed_at: number | null;
}

export interface Issue {
  id: number;
  repo_id: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason: string | null;
  status: string;
  priority: string;
  position: number;
  author_id: string | null;
  assignee_id: string | null;
  milestone_id: number | null;
  start_date: string | null;
  due_date: string | null;
  estimate: number | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  author_name?: string;
  assignee_name?: string | null;
  milestone_title?: string | null;
  comment_count?: number;
  labels?: Label[];
  repo_owner?: string;
  repo_name?: string;
}

export interface Label {
  id: number;
  repo_id: string;
  name: string;
  color: string;
  description: string;
}

export interface Milestone {
  id: number;
  repo_id: string;
  title: string;
  description: string;
  state: "open" | "closed";
  start_date: string | null;
  due_date: string | null;
  created_at: number;
  open_issues?: number;
  closed_issues?: number;
  repo_owner?: string;
  repo_name?: string;
}

export interface MergeRequest {
  id: number;
  repo_id: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "merged" | "closed";
  draft: number;
  source_branch: string;
  target_branch: string;
  head_oid: string | null;
  author_id: string | null;
  merged_by: string | null;
  merge_commit: string | null;
  merged_at: number | null;
  closed_at: number | null;
  created_at: number;
  updated_at: number;
  author_name?: string;
  merged_by_name?: string | null;
  comment_count?: number;
}

export interface Comment {
  id: number;
  repo_id: string;
  target_type: "issue" | "mr";
  target_id: number;
  author_id: string | null;
  kind: string;
  body: string;
  data: string | null;
  path: string | null;
  line: number | null;
  side: string | null;
  commit_oid: string | null;
  created_at: number;
  updated_at: number;
  author_name?: string;
}

export interface BranchRule {
  id: number;
  repo_id: string;
  pattern: string;
  allow_force_push: number;
  allow_delete: number;
  require_mr: number;
}

export interface Webhook {
  id: number;
  repo_id: string;
  url: string;
  secret: string | null;
  events: string;
  active: number;
  created_at: number;
}

export const now = () => Math.floor(Date.now() / 1000);

const REPO_SELECT = "SELECT r.*, u.username AS owner FROM repos r JOIN users u ON u.id = r.owner_id";

export async function getRepo(env: Env, owner: string, name: string): Promise<Repo | null> {
  return env.DB.prepare(`${REPO_SELECT} WHERE u.username = ? AND r.name = ?`).bind(owner, name).first<Repo>();
}

export async function getRepoById(env: Env, id: string): Promise<Repo | null> {
  return env.DB.prepare(`${REPO_SELECT} WHERE r.id = ?`).bind(id).first<Repo>();
}

export async function listReposForUser(env: Env, user: User | null, opts: { ownerId?: string; publicOnly?: boolean; q?: string } = {}): Promise<Repo[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.ownerId) {
    where.push("r.owner_id = ?");
    binds.push(opts.ownerId);
  }
  if (opts.q) {
    // instr, not LIKE: % and _ are ordinary characters, and D1 limits LIKE patterns to 50 bytes
    where.push("(instr(lower(r.name), lower(?)) OR instr(lower(r.description), lower(?)))");
    binds.push(opts.q, opts.q);
  }
  if (opts.publicOnly || !user) where.push("r.visibility = 'public'");
  else if (!user.is_admin) {
    where.push("(r.visibility = 'public' OR r.owner_id = ? OR EXISTS (SELECT 1 FROM collaborators c WHERE c.repo_id = r.id AND c.user_id = ?))");
    binds.push(user.id, user.id);
  }
  const sql = `${REPO_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY COALESCE(r.pushed_at, r.updated_at) DESC LIMIT 500`;
  const r = await env.DB.prepare(sql).bind(...binds).all<Repo>();
  return r.results;
}

export async function getUserByName(env: Env, username: string) {
  return env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first<User>();
}
export async function getUserById(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<User>();
}
export async function listUsers(env: Env) {
  return (await env.DB.prepare("SELECT * FROM users ORDER BY username").all<User>()).results;
}

export async function getBranchRules(env: Env, repoId: string) {
  return (await env.DB.prepare("SELECT * FROM branch_rules WHERE repo_id = ? ORDER BY id").bind(repoId).all<BranchRule>()).results;
}

export async function getCollaborators(env: Env, repoId: string) {
  return (
    await env.DB.prepare("SELECT c.role, u.* FROM collaborators c JOIN users u ON u.id = c.user_id WHERE c.repo_id = ? ORDER BY u.username").bind(repoId).all<User & { role: string }>()
  ).results;
}

export async function getCollaboratorRole(env: Env, repoId: string, userId: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT role FROM collaborators WHERE repo_id = ? AND user_id = ?").bind(repoId, userId).first<{ role: string }>();
  return r?.role ?? null;
}

export async function logActivity(env: Env, repoId: string, actorId: string | null, kind: string, data: Record<string, unknown>) {
  await env.DB.prepare("INSERT INTO activity (repo_id, actor_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)").bind(repoId, actorId, kind, JSON.stringify(data), now()).run();
}

export function parseJsonArray(s: string | null | undefined): string[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
