---
name: retro
description: End-of-session retrospective - write what went well, what was slow, unclear requirements, a better prompt for next time, and knowledge to add, at the end of the PR description. Use when finishing a task or PR, or when asked for a retro.
---

# Retrospective

Write this from the actual session (commands that failed, review rounds, corrections from the user), not a generic summary. Keep each bullet to one line. Skip a heading only if it truly has nothing.

Append to the end of the PR description (or the final message, if there's no PR):

```markdown
## Retrospective
**What went well:**
- ...
**What was slow:** (wasted steps, wrong turns, environment trouble, review rounds and why)
- ...
**Unclear requirements:** (what had to be asked or assumed)
- ...
**Suggested prompt for next time:** a rewritten version of the original request that would have avoided the slow parts.
> ...
**Knowledge to add:** concrete edits, each with its target file.
- `CLAUDE.md` / `docs/ARCHITECTURE.md` / `.claude/skills/<name>/SKILL.md`: ...
```

Then:

1. If "Knowledge to add" has items and they belong in this PR (corrections from the user, facts this PR depends on), make those edits now and say so.
2. Otherwise list them as follow-ups for the user.
3. If the same kind of task has now been done twice, propose a new skill for it.
