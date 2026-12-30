import type { Hono } from "hono";
import type { AppEnv, C } from "../lib/ctx";
import type { Env } from "../env";
import { now } from "../lib/db";
import { randomToken, sha256Hex, uuid } from "../lib/crypto";
import { createToken } from "../lib/tokens";

/**
 * Device authorization for agents (RFC 8628 style).
 *
 *   POST /api/v1/auth/device         → { device_code, user_code, verification_uri(_complete), expires_in, interval }
 *   (user opens verification_uri_complete in a browser — behind Cloudflare Access — and approves)
 *   POST /api/v1/auth/device/token   → 400 authorization_pending | slow_down | access_denied | expired_token
 *                                      200 { access_token, token_type, scope, ... } exactly once
 */

export const DEVICE_TTL = 600;
export const DEVICE_INTERVAL = 3;
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ"; // no vowels → no accidental words

export interface DeviceAuth {
  id: string;
  device_code_hash: string;
  user_code: string;
  client_name: string;
  hostname: string | null;
  scope: "read" | "write" | "admin";
  requester_ip: string | null;
  requester_location: string | null;
  user_agent: string | null;
  status: "pending" | "approved" | "denied";
  user_id: string | null;
  approved_scope: string | null;
  created_at: number;
  expires_at: number;
  last_poll_at: number | null;
}

function userCode(): string {
  const r = crypto.getRandomValues(new Uint8Array(8));
  let s = "";
  for (const b of r) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s.slice(0, 4) + "-" + s.slice(4);
}

/** Normalizes what a user types ("bcdf ghjk", "BCDFGHJK") to the stored form "BCDF-GHJK". */
export function normalizeUserCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[^A-Z]/g, "");
  if (s.length !== 8) return null;
  return s.slice(0, 4) + "-" + s.slice(4);
}

const clean = (v: unknown, max: number) =>
  typeof v === "string"
    ? v
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, max) || null
    : null;

export async function findPendingByUserCode(env: Env, code: string): Promise<DeviceAuth | null> {
  const row = await env.DB.prepare("SELECT * FROM device_auth WHERE user_code = ?").bind(code).first<DeviceAuth>();
  if (!row || row.expires_at < now()) return null;
  return row;
}

function oauthError(c: C, error: string, description: string, status: 400 | 429 = 400) {
  return c.json({ error, error_description: description }, status, { "cache-control": "no-store" });
}

export function registerDeviceApi(api: Hono<AppEnv>) {
  api.post("/auth/device", async (c) => {
    let b: Record<string, unknown> = {};
    try {
      const ct = c.req.header("content-type") ?? "";
      if (ct.includes("json")) b = ((await c.req.json()) as typeof b | null) ?? {};
      else if (ct.includes("form")) b = Object.fromEntries((await c.req.formData()).entries());
    } catch {}
    const t = now();
    await c.env.DB.prepare("DELETE FROM device_auth WHERE expires_at < ?").bind(t - 60).run();
    const ip = c.req.header("cf-connecting-ip") ?? null;
    const counts = await c.env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN requester_ip = ? THEN 1 ELSE 0 END) AS mine FROM device_auth WHERE status = 'pending'").bind(ip).first<{ total: number; mine: number | null }>();
    if ((counts?.mine ?? 0) >= 10 || (counts?.total ?? 0) >= 200) return oauthError(c, "slow_down", "too many pending sign-in requests — try again in a few minutes", 429);

    const scope = b.scope === "read" || b.scope === "admin" ? (b.scope as string) : "write";
    const cf = (c.req.raw as Request & { cf?: { city?: string; country?: string } }).cf;
    const location = [cf?.city, cf?.country].filter(Boolean).join(", ") || null;
    const deviceCode = randomToken(40);
    let code = userCode();
    for (let i = 0; i < 5 && (await c.env.DB.prepare("SELECT 1 FROM device_auth WHERE user_code = ?").bind(code).first()); i++) code = userCode();
    await c.env.DB.prepare(
      "INSERT INTO device_auth (id, device_code_hash, user_code, client_name, hostname, scope, requester_ip, requester_location, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(uuid(), await sha256Hex(deviceCode), code, clean(b.client_name, 60) ?? "Coding agent", clean(b.hostname, 80), scope, ip, location, clean(c.req.header("user-agent"), 200), t, t + DEVICE_TTL)
      .run();
    const verify = `${c.env.PUBLIC_URL}/login/device`;
    return c.json(
      {
        device_code: deviceCode,
        user_code: code,
        verification_uri: verify,
        verification_uri_complete: `${verify}?code=${code}`,
        expires_in: DEVICE_TTL,
        interval: DEVICE_INTERVAL,
      },
      200,
      { "cache-control": "no-store" },
    );
  });

  api.post("/auth/device/token", async (c) => {
    let deviceCode: string | undefined;
    try {
      const ct = c.req.header("content-type") ?? "";
      if (ct.includes("json")) deviceCode = ((await c.req.json()) as { device_code?: string }).device_code;
      else deviceCode = String((await c.req.formData()).get("device_code") ?? "");
    } catch {}
    if (!deviceCode) return oauthError(c, "invalid_request", "device_code is required");
    const hash = await sha256Hex(deviceCode);
    const row = await c.env.DB.prepare("SELECT * FROM device_auth WHERE device_code_hash = ?").bind(hash).first<DeviceAuth>();
    const t = now();
    if (!row) return oauthError(c, "expired_token", "unknown or expired device code — start the sign-in again");
    if (row.expires_at < t) {
      await c.env.DB.prepare("DELETE FROM device_auth WHERE id = ?").bind(row.id).run();
      return oauthError(c, "expired_token", "the sign-in request expired — start again");
    }
    if (row.status === "denied") {
      await c.env.DB.prepare("DELETE FROM device_auth WHERE id = ?").bind(row.id).run();
      return oauthError(c, "access_denied", "the user denied the sign-in request");
    }
    if (row.status === "pending") {
      const tooFast = row.last_poll_at !== null && t - row.last_poll_at < DEVICE_INTERVAL - 1;
      await c.env.DB.prepare("UPDATE device_auth SET last_poll_at = ? WHERE id = ?").bind(t, row.id).run();
      if (tooFast) return oauthError(c, "slow_down", `poll at most every ${DEVICE_INTERVAL} seconds`);
      return oauthError(c, "authorization_pending", "waiting for the user to approve in the browser");
    }
    // approved: claim the row atomically so the token is issued exactly once
    const claimed = await c.env.DB.prepare("DELETE FROM device_auth WHERE id = ? AND status = 'approved' RETURNING *").bind(row.id).first<DeviceAuth>();
    if (!claimed || !claimed.user_id) return oauthError(c, "expired_token", "this sign-in was already completed");
    const user = await c.env.DB.prepare("SELECT username, email, display_name FROM users WHERE id = ?").bind(claimed.user_id).first<{ username: string; email: string | null; display_name: string | null }>();
    if (!user) return oauthError(c, "access_denied", "user no longer exists");
    const scope = claimed.approved_scope ?? claimed.scope;
    const name = `${claimed.client_name}${claimed.hostname ? " · " + claimed.hostname : ""} · ${new Date(t * 1000).toISOString().slice(0, 10)}`;
    const tok = await createToken(c, claimed.user_id, name, scope, null, null, "device");
    return c.json(
      {
        access_token: tok.token,
        token_type: "bearer",
        scope,
        token_id: tok.id,
        token_name: name,
        user: { username: user.username, email: user.email, display_name: user.display_name },
        server: c.env.PUBLIC_URL,
        git_url_prefix: `${c.env.PUBLIC_URL}/git/`,
      },
      200,
      { "cache-control": "no-store" },
    );
  });
}
