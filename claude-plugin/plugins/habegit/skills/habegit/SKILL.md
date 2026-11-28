---
name: habegit
description: Work with habeGit, the user's self-hosted git forge (git over HTTPS on Cloudflare) — cloning and pushing habeGit repositories, issues, the kanban board, milestones/roadmap and merge requests. Use whenever a repository's remote points at a habeGit server (URL contains /git/<owner>/<repo>.git), when the user mentions habeGit, or asks to work on a habeGit issue or merge request.
user-invocable: false
---

# Working with habeGit

habeGit hosts git repositories (addressed as `owner/name`) plus an issue tracker, kanban board, roadmap (milestones with start/due dates) and merge requests (MRs, numbered `!N`; issues are `#N`).

## Tools, in order of preference

1. **MCP tools `mcp__plugin_habegit_habegit__*`** — `list_issues`, `get_issue`, `create_issue`, `update_issue`, `comment_issue`, `list_merge_requests`, `get_merge_request`, `create_merge_request`, `comment_merge_request`, `merge_merge_request`, `get_roadmap`, `list_milestones`, `read_file`, `list_directory`, `search_code`, `compare`, `commit_files`, …
2. **`habegit` CLI** (on PATH via this plugin; `habegit help`) — same operations from Bash. Infers the repository from the `origin` remote.
3. **Raw REST** — `habegit api GET /repos/<owner>/<name>/issues`.

## Git

- Clone: `git clone $HABEGIT_URL/git/<owner>/<name>.git`. Git authenticates through `~/.config/habegit/gitconfig` (written by `habegit login`, or by the plugin in cloud sessions). If git or the API answer 401, use the setup skill to sign in.
- Create a repository: `create_repository` MCP tool, `habegit repo create <name> [--public] [--description d]`, or push to a new URL under your own user.
- In cloud sessions, repositories listed in `HABEGIT_REPOS` are already cloned under `~/habegit/<owner>/<name>` — check the session context.
- Pushing to `<you>/<new-name>.git` creates a private repository automatically.
- Open a merge request while pushing:
  ```bash
  git push -o mr.create -o mr.target=main -o mr.title="Short title" -o mr.description="Closes #12" origin HEAD
  ```
  Add `-o mr.draft` for a draft. Without `mr.create`, the push output prints a link to create one.
- Private branches: in public repositories some branch patterns may be hidden from anonymous users. Never move private work onto a public branch unless asked.
- Protected branches can reject force pushes, deletions, or direct pushes ("changes must go through a merge request") — then use a feature branch + MR.

## Conventions

- Branch names: `issue-<n>-<short-slug>` for issue work.
- Commit messages: imperative summary line; reference issues with `Refs #N`; use `Fixes #N` only when the commit on the default branch fully resolves it (it auto-closes).
- MR descriptions: summary, bullet list of changes, testing notes, and `Closes #N` for each issue resolved — merging closes them.
- Board statuses: `backlog → todo → in_progress → in_review → done`. When you start an issue set `in_progress`; when its MR is open set `in_review`; closing sets `done`.
- Keep issue comments concise and factual; post progress updates on long tasks.

## Troubleshooting

- `401` / `Authentication required`: token missing or revoked — the user creates one at `<HABEGIT_URL>/settings/tokens` (or `/settings/claude`) and sets `HABEGIT_TOKEN`.
- Connection errors in cloud sessions: the environment must allow the habeGit host (network access *Limited* with the host added, or *Full*).
- `not our ref`: the commit is only on a private branch you can't see with this token.
