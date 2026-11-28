---
name: work-on-issue
description: Pick up a habeGit issue end to end — read it, branch, implement, test, push and open a merge request that closes it.
argument-hint: "<issue-number> [owner/repo]"
---

Work on habeGit issue **$ARGUMENTS**.

1. Determine the repository: the second argument if given, otherwise the current project's habeGit `origin` (or the only repository cloned under `~/habegit`). If ambiguous, list candidates with `list_repositories` and ask.
2. Read the issue with `get_issue` (full timeline). Summarize the goal and acceptance criteria in 2–4 bullets. If requirements are unclear, ask before coding.
3. Set the issue status to `in_progress` (`update_issue`), and assign it to the authenticated user if unassigned (`whoami`).
4. `git fetch origin` and create a branch `issue-<n>-<slug>` from the up-to-date default branch.
5. Implement the change. Follow the repository's conventions; run its tests/linters. Commit in logical steps with messages that reference `Refs #<n>`.
6. Push and open a merge request:
   ```bash
   git push -o mr.create -o mr.title="<title>" -o mr.description="Closes #<n>" -u origin HEAD
   ```
   Then refine the MR description with `update_merge_request` (summary, changes, how it was tested, `Closes #<n>`).
7. Set the issue status to `in_review` and add a short comment on the issue linking the MR (`!<mr-number>`).
8. Report back: branch, MR link, what changed, test results, open questions. Do not merge unless the user asks.
