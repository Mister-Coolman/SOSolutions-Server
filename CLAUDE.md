# SOSolutions-Server

Node.js (Express + `ws`) backend for the SOSolutions iOS app: bridges a Twilio voice call to
text for deaf and hard-of-hearing callers. One file, `server.js`. The iOS client lives in
`Mister-Coolman/SOSolutions`.

**Read `docs/ARCHITECTURE.md` first; update it when a PR changes structure** (new route,
new WebSocket message, new session field, new external service, new env var).

## Commands

| What | Command | Notes |
| --- | --- | --- |
| Install | `npm ci` | Needs **Node 24+** (`engines`; `node-app-attest`). Cloud: the SessionStart hook runs this. |
| Run | `npm start` (`node server.js`) | Exits at startup listing any missing env var (see `.env.example`). |
| Syntax check | `node --check server.js` | There is no linter or type checker in this repo. |
| Call-flow checks | `node .claude/skills/verify-change/scenarios.cjs` | Stubs Twilio + ElevenLabs; writes `.verification/scenarios.json`. |
| Tests | none | `npm test` is the npm placeholder and always fails. Don't report it as a test run. |

Real calls need Twilio, Deepgram, ElevenLabs and Fireworks credentials and a public URL;
cloud sessions don't have them. Use the scenario harness instead (`verify-change` skill).

## Work loop

1. **Ask before you build.** Answer from the code: which parts of `server.js` are involved
   (see the section map in `docs/ARCHITECTURE.md`), which existing route/handler to copy,
   and which scenarios in `scenarios.cjs` cover it.
2. **Plan with a checkpoint.** Use the `plan-task` skill. For size M or larger, or an area
   you haven't read yet, stop and wait for approval before editing.
3. **Size the task.** More than about 3 hours of human work → propose a split into
   sequential or parallel sub-tasks before coding (see "Parallel work").
4. **Build to an existing pattern.** Name the handler or function you are imitating
   (e.g. "same auth + limiter shape as `/start-session`").
5. **Verify like a user.** Use the `verify-change` skill: `node --check`, boot + `/health`,
   the scenario harness, and a new scenario for any changed call-flow behaviour. Show that
   a new scenario fails on the old code (`SERVER=` option) and passes on the new.
6. **Self-review.** Run the `reviewer` subagent on the diff and plan. Fix findings and run
   it again until there are no high or medium findings.
7. **Capture knowledge.** Record corrections and discovered facts here, in
   `docs/ARCHITECTURE.md` ("Sharp edges"), or in a skill.
8. **Retrospective.** Use the `retro` skill; the PR description ends with it.

**Definition of done:** `node --check server.js` clean; all scenarios pass (plus new ones
for changed behaviour); verification evidence summarized in the PR; reviewer subagent has
no high/medium findings; CLAUDE.md / ARCHITECTURE.md / skills updated if anything was
learned; app-side changes noted if the HTTP or WebSocket contract changed.

**Sizing rule:** more than about 3 hours of human work → propose a split before coding.

**Knowledge rule:** when the user corrects you, propose the matching edit to this file,
`docs/ARCHITECTURE.md`, or a skill in the same PR.

## Parallel work

- Use Explore-type subagents for wide searches; use the `reviewer` subagent for review.
- When a task splits into independent parts, list them (goal, files, branch name each) so
  the user can launch one cloud session per part, each on its own branch.
- Contract changes span both repos: list the server part and the app part separately and
  say which must deploy first (normally the server, staying backward compatible).

## Repo conventions

- Commits and PRs appear as the human author only: no AI co-author trailers or
  "Generated with" footers.
- Don't push to `main`; work on a branch and let the user open or merge the PR.
- Twilio callbacks arrive late, duplicated and out of order. Any handler that reacts to
  them must be safe when the session is already gone or a newer event has landed
  (see "Sharp edges" in `docs/ARCHITECTURE.md`).
- Never log full phone numbers, transcripts or tokens.
