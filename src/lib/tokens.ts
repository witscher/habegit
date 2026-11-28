import type { Env } from "../env";
import { now } from "./db";
import { randomToken, sha256Hex, uuid } from "./crypto";
import { HttpError } from "./services";
import { TOKEN_PREFIX } from "./auth";

export async function createToken(c: { env: Env }, userId: string, name: string, scope: string, expiresDays: number | null, repoIds: string[] | null, source: string | null = null) {
  if (!name.trim()) throw new HttpError(400, "token name required");
  if (!["read", "write", "admin"].includes(scope)) throw new HttpError(400, "invalid scope");
  const token = TOKEN_PREFIX + randomToken(36);
  const id = uuid();
  await c.env.DB.prepare("INSERT INTO tokens (id, user_id, name, token_hash, prefix, scope, repo_ids, created_at, expires_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, userId, name.trim(), await sha256Hex(token), token.slice(0, 10), scope, repoIds && repoIds.length ? JSON.stringify(repoIds) : null, now(), expiresDays ? now() + expiresDays * 86400 : null, source)
    .run();
  return { id, token };
}
