---
name: add-app-route
description: Add or change an HTTP route or WebSocket message that the iOS app uses (e.g. /end-call, /mute, /attest/*, a new event type on /app). Covers auth, rate limits, session lookup, Twilio-timing safety, the app-side call, and docs. Use whenever the app/server contract changes.
---

# Add or change an app-facing route or message

## Server side (`server.js`)

1. **Pattern:** copy the closest existing route: `/speak` or `/end-call` for session actions, `/start-session` for actions that cost money (dialing), `/attest/*` for pre-auth flows.
2. **Auth:** app routes use `requireClientAuth` (X-App-Key, plus App Attest bearer when `REQUIRE_APP_ATTEST=true`). Only `/attest/*` uses `requireAppKeyOnly`. Twilio webhooks use `requireTwilioSignature`. Never leave a route unauthenticated except `/health`, `/tts*`.
3. **Rate limit** anything that dials, calls a paid API, or does a Twilio lookup per request (`rateLimit({ windowMs, max })`).
4. **Session lookup:** use `sessions[sessionId]` and return 404/409 when missing or not ready. Use `getOrCreateSession` only where creating a session is correct.
5. **Twilio timing:** if the route depends on the dispatcher being on the call, use `isCalleeInConference(session)` (with `{ force: true }` for one-off critical actions like hang-up), not `calleeCallSid`.
6. **Status codes** must let the app tell success from failure: 2xx only when the action really happened or is queued to happen; 409 for "not now" (not ready, ending).
7. **WebSocket messages:** send with `notifyApp(session, { type, sessionId, ..., ts: nowIso() })`. New `type` values need a handler in the app.

## App side (`Mister-Coolman/SOSolutions`)

- HTTP calls go through `TwilioVoiceManager.postToServer` (`SOSolutions/Chat/VoIPView.swift`) or `SecretsHelper.serverRequest(url:)`, which attach `X-App-Key` and the App Attest token. On 401, call `AppAttestManager.shared.invalidateToken()` and retry once (see `speak`).
- Check the HTTP status, not just the transport error; surface failures to the user.
- WebSocket messages are handled in `handleWebSocketMessage` in the same file.

## Docs and rollout

- Update the README API table (and "Security" if auth differs) and `docs/ARCHITECTURE.md` (section map, message list).
- Deploy the server first and stay backward compatible with the current App Store build; note app-side follow-up in the PR.

## Verify

Add a scenario in `.claude/skills/verify-change/scenarios.cjs` for the new route (happy path + one failure status) and follow the `verify-change` skill.
