# githab

A GitHub/GitLab-style git forge that runs entirely on Cloudflare — live at **https://githab.davebuilds.net**.

- **Git over HTTPS** (smart HTTP protocol v2 and v0/v1): clone, fetch, push, shallow/deepen/unshallow, partial clone (`--filter=blob:none`), tags, atomic pushes, push options.
- **Web UI behind Cloudflare Access** — code browser with syntax highlighting, README rendering, blame-free history, commit/compare diffs, branches/tags, code search, file finder (`t`), tar.gz archives, in-browser editing/uploading.
- **Personal access tokens** (long-lived, optional expiry, read/write/admin scope, optional per-repo restriction) for git, the REST API and MCP — those endpoints are *not* behind Access.
- **Public and private repositories**; public repos can have **private branches** (glob patterns) that are invisible to non-collaborators everywhere: ref advertisement, fetch-by-SHA, web UI, API, merge requests.
- **Issue tracker**: labels, milestones, assignees, priorities, start/due dates, estimates, Markdown with `#123`/`!12`/`@user` links, timelines, auto-close via `Fixes #N` / `Closes #N`.
- **Kanban board** (backlog → todo → in progress → in review → done, drag & drop) and a **roadmap** (Gantt timeline of milestones and scheduled issues, per repo and across all repos).
- **Merge requests**: compare, commits, diff with inline review comments, 3-way merge (merge commit / squash / fast-forward) with conflict detection, drafts, retargeting, "merged by push" detection, `git push -o mr.create`.
- **Branch protection** (no force-push / no deletion / require MR), collaborators (read/write/admin), webhooks (HMAC-signed, delivery log), **push mirroring** to GitHub, **GitHub import** (all refs + issues, comments, labels, milestones).
- **REST API** (`/api/v1`) and **MCP server** (`/mcp`, streamable HTTP, 31 tools).
- **Claude Code plugin** in [`claude-plugin/`](claude-plugin/) (published separately on GitHub) for local and cloud sessions.

## Architecture

```
Browser ──Access──┐                         ┌─ D1 (users, repos, tokens, issues, MRs, webhooks, activity)
git / API / MCP ──┼─> Worker (Hono) ────────┼─ Durable Object per repository (SQLite):
anonymous /p/* ───┘     │                   │    git objects (zlib), commit index, refs, HEAD
                        │                   ├─ R2: objects > 4 MB
                        └─ Queue githab-events → webhooks, MR sync, issue auto-close, mirror push, imports
```

- `src/git/` — the git implementation: pkt-line, streaming packfile reader (ofs/ref deltas, thin packs), pack writer, protocol v2/v0 upload-pack, receive-pack, generation numbers, merge-base, revision walking, shallow logic, tree diff, 3-way merge (diff3), tar.gz archives, git HTTP client (import / push mirror).
- `src/git/store.ts` — `RepoStore` Durable Object: one SQLite database per repository (up to 10 GB), RPC methods used by the UI/API.
- `src/routes/git.ts` — `/git/<owner>/<repo>.git/*` auth + forwarding; push-to-create.
- `src/api/`, `src/mcp/`, `src/ui/` — REST API, MCP server (reuses the API internally), server-rendered UI (Hono JSX) + `public/static/app.js`.
- `src/lib/auth.ts` — Access JWT verification (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie, RS256 against the team certs), token auth (Basic or Bearer, hashed with SHA-256), permission levels.

### Access configuration (already set up)

| Access application | Destinations | Policy |
| --- | --- | --- |
| `githab` | `githab.davebuilds.net` | `David_at_heidt.biz allow`, `claude-mbpro access` (service token acts as the first admin) |
| `githab public endpoints` | `/git`, `/api`, `/mcp`, `/p` (+ `/*`), `/static/*`, `/healthz` | `bypass for everyone` — the Worker authenticates these itself |

The Worker additionally validates the Access JWT for every UI request (`ACCESS_AUD` = the `githab` app's AUD). To add people: extend the Access policy; users are created on first sign-in, admins can promote them under `/admin`, repo owners add them as collaborators.

## Usage

```bash
# token: https://githab.davebuilds.net/settings/tokens
git clone https://githab.davebuilds.net/git/david/<repo>.git        # username: anything, password: ghb_… token
git push https://githab.davebuilds.net/git/david/new-repo.git main  # creates a private repo on first push
git push -o mr.create -o mr.title="Fix x" -o mr.description="Closes #3" origin HEAD
curl -H "Authorization: Bearer ghb_…" https://githab.davebuilds.net/api/v1/repos
```

Private branches in a public repository are only visible when git sends your token, and git only answers auth challenges — so set this once (git ≥ 2.46), or use the header variant for older git:

```bash
git config --global http.https://githab.davebuilds.net/.proactiveAuth basic
git config --global http.https://githab.davebuilds.net/.extraHeader "X-Githab-Token: ghb_…"
```

Public repositories: anonymous `git clone https://githab.davebuilds.net/git/<owner>/<repo>.git`, read-only web view at `https://githab.davebuilds.net/p/<owner>/<repo>`.

## Development & deployment

```bash
npm install
npx wrangler d1 migrations apply githab --local
npm run dev            # wrangler dev on :8787 — uses .dev.vars (DEV_USER_EMAIL signs you in locally)
npm run typecheck
npm run deploy         # cf deploy (cloudflare.config.ts)
cf d1 migrations apply 758f4bff-30e7-4e88-af67-1a012ad4da01 --dir migrations   # schema changes
```

`.dev.vars` (not committed):

```
DEV_USER_EMAIL=dev@example.com
PUBLIC_URL=http://localhost:8787
ENCRYPTION_KEY=local-dev-key
```

Production secret: `ENCRYPTION_KEY` (encrypts mirror/import tokens and webhook secrets). Resources: D1 `githab`, R2 `githab-objects`, Queue `githab-events`, Durable Object class `RepoStore`, custom domain `githab.davebuilds.net`.

## Limits

- Push size: one push request may be up to the zone's request body limit (500 MB on this Enterprise zone). Tested: Django (570k objects, 294 MB pack) pushed in ~4.5 min and cloned back in ~2 min; express.js (34k objects) push 22 s / clone 10 s.
- Packs are served without deltas (objects are stored individually, compressed), so clones transfer more bytes than from GitHub.
- Per-request CPU limit is 5 minutes (configured); a single repository DO holds up to 10 GB.
- No SSH, no git LFS, no CI runner, no blame view.
