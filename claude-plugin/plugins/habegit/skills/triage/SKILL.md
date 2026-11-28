---
name: triage
description: Triage and plan a habeGit repository — review open issues, apply labels/priorities, organize the board and milestones, and summarize the roadmap.
argument-hint: "[owner/repo]"
disable-model-invocation: true
---

Triage the habeGit repository `$ARGUMENTS` (default: current project's habeGit origin).

1. Gather: `list_issues` (state open, limit 200), `list_labels`, `list_milestones`, `get_roadmap`, and open merge requests.
2. Produce a triage table: issue, current status/labels/priority/milestone, and your proposed changes (type label, priority, milestone, status, start/due dates). Flag duplicates, stale issues (no activity, unclear), and issues already fixed by merged MRs.
3. Ask the user to confirm the proposals (they may edit). Only after confirmation apply them with `update_issue` / `create_milestone` / `create_label`.
4. Finish with a roadmap summary: per milestone the scope, progress (closed/total), date risk (overdue or too much open work), and the next 3 issues to pick up.
