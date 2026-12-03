---
name: verify-change
description: Verify a server change like a user would - syntax check, boot the server, run the stubbed call-flow scenarios (Twilio and ElevenLabs faked), add a scenario for changed behaviour, and summarize the evidence for the PR. Use after any change to server.js or dependencies, and before opening or updating a PR.
---

# Verify a server change

The server has no UI, so "using it like a user" means driving its HTTP routes, Twilio
webhooks and the app WebSocket the way the iOS app and Twilio do. Real Twilio, Deepgram,
ElevenLabs and Fireworks calls need credentials a cloud session doesn't have; the harness in
this folder stubs Twilio and ElevenLabs instead.

Evidence goes in `.verification/` (gitignored). Summarize it in the PR; don't commit it.

## 1. Environment

```bash
node -v            # must be v24.x; if not, see docs/cloud-environment.md
npm ci             # cloud sessions: the SessionStart hook already did this
```

No database, Docker or Redis is used by this project.

## 2. Static check

```bash
node --check server.js
```

There is no linter, type checker or unit test suite. `npm test` is the npm placeholder and
always fails; don't run it as a check.

## 3. Boot and health

```bash
node .claude/skills/verify-change/scenarios.cjs boot
```

This starts `server.js` with dummy credentials and calls `GET /health`.

## 4. Call-flow scenarios

```bash
node .claude/skills/verify-change/scenarios.cjs            # all
node .claude/skills/verify-change/scenarios.cjs hangup     # names containing "hangup"
```

Each scenario forks a fresh server (the `/start-session` limit is 5/min per IP) with
`stub-services.cjs` preloaded, then drives it with:

- `s.post(route, body)` for app routes (JSON + `X-App-Key`)
- `s.twilio(route, body)` / `s.conf(sessionId, conferenceSid, event, label, callSid)` for Twilio webhooks (signature checks off)
- `s.appSocket(sessionId)` for the app WebSocket (`register()`, `messages`)
- `s.events()` for what the server asked Twilio/ElevenLabs to do (`calls.create`, `calls.update`, `conference.update`, `participant.update`, `participant.fetch`, `tts`)
- `s.stub({ inConf: ['CF..:CA..'], fetchDelayMs, participantStatus, failAnnounce, fallbackMs })` to make Twilio report a participant as joined (with a given status, default `connected`), answer slowly, reject the next `failAnnounce` announcements, or shorten the queue's fallback timer for items started afterwards (`0` restores it)

Output: PASS/FAIL per scenario, plus `.verification/scenarios.json`.

## 5. Cover the change

For any change in call-flow behaviour:

1. Add a scenario to `scenarios.cjs` that exercises it (copy the closest existing one).
2. Show it **fails on the old code** and passes on the new:
   ```bash
   mkdir -p .verification
   git show origin/main:server.js > .verification/server.old.js
   SERVER=.verification/server.old.js node .claude/skills/verify-change/scenarios.cjs <name>
   rm -rf .verification/server.old.js .verification/tmp-tts .verification/data
   node .claude/skills/verify-change/scenarios.cjs
   ```
3. If a scenario can't express the change (real audio, Deepgram, App Attest with a real device), say so in the PR and list the manual check instead.

For a route or WebSocket contract change, also save one request/response pair as evidence.
Record it inside the scenario that covers the route, so it runs against the stubbed server:

```js
const r = await s.post('/your-route', { sessionId: 's1' });
fs.writeFileSync(path.join(REPO, '.verification/your-route.json'),
  JSON.stringify({ status: r.status, body: await r.json() }, null, 2));
```

## 6. Report in the PR

```markdown
## Verification
- Node: v24.x
- `node --check server.js`: clean
- Scenarios: N/N passed (`.verification/scenarios.json`); new: `<name>` fails on main, passes here
- Not verifiable here: (e.g. real Twilio audio, Deepgram transcripts) -> manual check: ...
```

Never claim a real call was tested unless one was.
