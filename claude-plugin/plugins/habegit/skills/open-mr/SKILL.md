---
name: open-mr
description: Push the current branch to habeGit and open (or update) a merge request with a well-written description.
argument-hint: "[target-branch]"
---

Open a habeGit merge request for the current branch (target: `$ARGUMENTS`, default: the repository's default branch).

1. Check `git status` — commit or ask about uncommitted changes. Refuse if the current branch *is* the target branch; suggest creating a feature branch.
2. `git fetch origin` and look at `git log --oneline origin/<target>..HEAD` and the diff stat to understand the change.
3. Find related issues: commit messages (`#N`), the branch name (`issue-<n>-…`), or `list_issues` with a query.
4. Push: `git push -u origin HEAD`.
5. If an open MR already exists for this branch (`list_merge_requests`), update its description instead of creating a new one.
6. Otherwise `create_merge_request` with:
   - title: concise, imperative
   - body: **Summary**, **Changes** (bullets), **Testing**, and `Closes #N` lines for fully resolved issues
   - `draft: true` if work is incomplete
7. Move related issues to `in_review`. Print the MR URL and the mergeability status from `get_merge_request` (mention conflicts if any).
