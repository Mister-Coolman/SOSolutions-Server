---
name: plan-task
description: Plan a change before editing code - answer what's involved from the code, write a sized plan with a definition of done, and stop for approval when the task is M or larger or in unfamiliar code. Use at the start of any non-trivial task (more than a one-line fix), or when asked to plan.
---

# Plan a task

## 1. Ask before you build

Answer these from the code (read `docs/ARCHITECTURE.md` first; use an Explore subagent for wide searches). Cite file paths and function names.

- Which files, functions, routes or views are involved?
- Which existing code is the closest pattern to copy?
- What covers it today: tests, verification scenarios, manual checks?
- Does it cross the app/server boundary (HTTP route, WebSocket message, header, env var)? If so, both repos change.
- What could break for a caller mid-emergency if this goes wrong?

If an answer depends on something you can't see (credentials, device behaviour, product intent), list it under "Open questions" instead of guessing.

## 2. Write the plan

Use this template in your reply (and later in the PR description):

```markdown
## Plan
**Goal:** one sentence, user-visible outcome.
**Size:** XS (<30 min) | S (<1 h) | M (1-3 h) | L (>3 h, must split)
**Files:** path - what changes
**Pattern to follow:** path:function - why it's the model
**Steps:**
1. ...
**Risks:** what could go wrong, and how you'll notice
**Definition of done:**
- [ ] checks from CLAUDE.md "Definition of done"
- [ ] task-specific checks (e.g. new scenario fails on old code, passes on new)
**Open questions:** (if any)
```

## 3. Size it

- **L (more than about 3 hours of human work):** don't start. Propose a split into sub-tasks, each S or M, with its own goal, files, definition of done and suggested branch name. Mark which can run in parallel (one cloud session each) and which are sequential.
- Cross-repo changes count the work in both repos.

## 4. Checkpoint

- **M or larger, or code you haven't read before:** post the plan and stop. Wait for approval or edits before changing files.
- **XS / S in familiar code:** post the plan and continue, unless the user asked to review plans first.
- If the plan changes materially while building (new files, new risk, size grows), post the update before continuing.
