import type { RepoStore } from "./git/store";

export interface Env {
  DB: D1Database;
  REPO: DurableObjectNamespace<RepoStore>;
  BLOBS: R2Bucket;
  EVENTS?: Queue<EventMessage>;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string; // e.g. https://team.cloudflareaccess.com
  ACCESS_AUD: string; // comma separated list of allowed audience tags
  PUBLIC_URL: string; // https://habegit.davebuilds.net
  ENCRYPTION_KEY?: string; // base64 32 bytes, for stored remote credentials + webhook secrets
  DEV_USER_EMAIL?: string; // local development only
}

export type EventMessage =
  | { kind: "push"; repoId: string; actorId: string | null; updates: RefUpdate[] }
  | { kind: "issue"; repoId: string; actorId: string | null; action: string; issueNumber: number }
  | { kind: "issue_comment"; repoId: string; actorId: string | null; issueNumber: number; commentId: number }
  | { kind: "merge_request"; repoId: string; actorId: string | null; action: string; number: number }
  | { kind: "mirror"; repoId: string }
  | { kind: "import"; repoId: string; actorId: string | null; url: string; auth: string | null; issues: boolean };

export interface RefUpdate {
  ref: string;
  old: string;
  new: string;
  /** set by merges done in habeGit, which log their own activity */
  viaMerge?: boolean;
}

/** Context passed from the Worker to the repository Durable Object for git protocol requests. */
export interface GitCtx {
  repoId: string;
  canRead: boolean; // may see everything incl. private branches
  canWrite: boolean;
  isAdmin: boolean; // repo admin: may bypass branch protection
  hidden: string[]; // ref patterns hidden from this principal
  protected: ProtectRule[];
  actorId: string | null;
  actorName: string;
}

export interface ProtectRule {
  pattern: string;
  allowForcePush: boolean;
  allowDelete: boolean;
  requireMergeRequest: boolean;
}
