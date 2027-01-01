# Architecture map

A map for finding your way around `server.js`. The [README](../README.md) explains the call
lifecycle, the playback queue, the API tables and env vars in prose; this file says where
each piece lives and what to watch out for. Keep it current: update it in any PR that
changes structure.

## Shape

- **One process, one file.** Everything is in [`server.js`](../server.js) (~1,450 lines),
  split into sections marked `// -------------------- Name --------------------`.
- **State is in memory.** `sessions` (keyed by the app-generated `sessionId`), App Attest
  challenges and rate-limit counters live in the process. A restart drops live calls, and
  the server can't run as more than one instance.
- **Disk:** generated MP3s in `tmp-tts/` (deleted after 10 min); App Attest device keys in
  `APP_ATTEST_STORE_PATH` (default `data/app-attest-keys.json`; must be a Railway volume).
- **Deploy:** Railway, from `main`. Node 24+.

## Section map (`server.js`)

Rows are the `// ---- <name> ----` markers in `server.js` (grep for them), in file order;
approximate start lines in brackets. The first rows are unmarked code above the first marker.

| Section marker | Key functions / routes | Owns |
| --- | --- | --- |
| *(top, unmarked)* | `REQUIRED_ENV`, `missingEnv` check | Env vars; exits if any required one is unset |
| Request authentication (≈78) | `requireClientAuth`, `requireTwilioSignature`, `rateLimit`, `isAllowedDialTarget` | `X-App-Key` (+ App Attest bearer when required), Twilio signatures, per-IP limits, dial allow-list |
| App Attest (≈143) | `verifyAttestSessionToken`, `signAttestSessionToken`, key store; **also** the session helpers (`getOrCreateSession`, `cleanLocation`, `isCalleeInConference` / `startCalleeLookup`, `findSessionByCallSid`, `notifyApp`, `cleanupSessionIfEmpty`, `sweepIdleSessions`) and Deepgram (`createDeepgramConnection`) | Attestation tokens, session lifecycle, "has the dispatcher joined?", speech-to-text |
| WebSocket (≈490) | `wss.on('connection')`: `/app` and `/media-stream` | App event channel; Twilio media in → Deepgram |
| Twilio Voice SDK token (≈683) | `GET /token` | Twilio Voice SDK access token |
| App Attest endpoints (≈713) | `/attest/challenge`, `/attest/register`, `/attest/session` | Only registered when `APPLE_TEAM_ID` + `APP_BUNDLE_ID` are set |
| Session bootstrap (≈781) | `POST /start-session` | Dials the dispatcher (outbound PSTN leg) |
| TwiML endpoints (≈823) | `/twiml/app-join`, `/twiml/callee-join` | Conference joins; callee leg starts the media stream |
| TTS queue (≈893) | `drainTtsQueue`, `enqueueTts`, `normalizeForSpeech`, `synthesizeToAnnounceUrl` | Pre-TTS speech normalization (US street abbreviations except `St.`, directionals, digit-spaced phone numbers, negative coordinates), ElevenLabs synthesis (with slower/higher-stability `voice_settings` for intro and goodbye; defaults for `/speak`), one announcement at a time |
| Intro message (≈994) | `playIntroMessage` | Spoken when the dispatcher joins |
| Status callbacks (≈1021) | `POST /conference-events`, `POST /call-status` | Twilio events → session state + app notifications |
| Conference participant controls (≈1162) | `POST /mute` | |
| ElevenLabs TTS via conference announcement (≈1193) | `POST /speak`, `POST /end-call`, `GET /tts/:file`, `GET /tts-twiml/:file` | Replies and the goodbye |
| Fireworks passthrough (≈1346) | `POST /fireworks/chat`, `stripReasoningFromResponse` | Photo descriptions for the app (model chosen by the app) |
| Health/debug (≈1419) | `GET /health`, `GET /sessions/:sessionId` | |
| Startup (≈1450) | `server.listen(PORT)` | |

## Data flow of a call

```text
iOS app ──GET /token──────────────► server ──► Twilio access token
iOS app ══WS /app?sessionId═══════► server     (register → "registered")
iOS app ──Voice SDK connect───────► Twilio ──POST /twiml/app-join──► conference room_<id>  (label app-<id>)
iOS app ──POST /start-session─────► server ──calls.create──► dispatcher phone
dispatcher answers ──► Twilio ──POST /twiml/callee-join──► <Stream> + conference (label callee-<id>)
Twilio ══WS /media-stream (callee audio)══► server ══► Deepgram ──► "transcription" ══► app
Twilio ──POST /conference-events──► server   (participant-join callee → intro TTS)
iOS app ──POST /speak─────────────► server ──ElevenLabs──► MP3 ──announceUrl──► dispatcher
iOS app ──POST /end-call──────────► server ──goodbye TTS──► announcement-end/-fail ──"call-ending"══► app
```

WebSocket messages to the app (`type`):

- `transcription` (`transcript`, `isFinal`, `confidence`, `role`, `callSid`)
- `captions-status` (`status`: `paused`, `active`) — sent when Deepgram disconnects/fails mid-call (and on `register` if currently paused) and when it reconnects. Audio arriving before initial open or during a disconnect is held in a bounded 5 s μ-law ring buffer (40 KB) and flushed once Deepgram opens
- `speaking` (`state`: `start`, `stop`, `error`). `start` carries the `text` now playing; an
  item finished without error when the next `start` or a `stop` arrives. `error` carries
  `target` and `text`, plus `error` (a `/speak` failure, also reported by its HTTP status) or
  `reason: announcement-failed` for text that was accepted but never played: Twilio
  `announcement-fail`, Twilio rejected a queued item, the intro couldn't be made or played
  (its text holds the caller's location), or `/end-call` dropped it from the queue
  (`detail: dropped-at-hang-up`). The app clears its banner on any `error`, marks the
  matching reply bubble "Not delivered" on `announcement-failed`, and resends the location
  when the intro failed
- `call-status` (Twilio `CallStatus`, see Sharp edges)
- `conference` (Twilio `StatusCallbackEvent`)
- `server` (`event`: `registered`, `app-ws-connected`, `stream-started`; the app ignores
  `stream-started` today)
- `call-ending` (`reason`: `not-answered`, `tts-failed` (goodbye couldn't be made or played),
  `fallback-timeout`, or none)

The app's handler is `handleWebSocketMessage` in the client's
`SOSolutions/Chat/VoIPView.swift`; change both sides together.

## Session state that matters

| Field | Set by | Meaning |
| --- | --- | --- |
| `conferenceSid` | conference events (not teardown events) | Present once the conference exists |
| `appCallSid` / `calleeCallSid` | `/start-session`, conference events, `/media-stream` `start` (callee); cleared on leave / final status | Legs still alive |
| `calleeJoined` | `participant-join` of `callee-<id>`, or a Twilio participant lookup | Dispatcher is actually in the conference (not just dialed) |
| `ending` | `/end-call` | Caller hung up; replies are refused |
| `ttsQueue`, `announcementPlaying`, `currentlyPlayingItem` | TTS queue | Playback serialization |
| `announcementSeqs` | announcement callbacks | `ConferenceSid:SequenceNumber` already handled, to drop Twilio redeliveries |
| `dialPending` | `/start-session` around `calls.create` | Keeps `cleanupSessionIfEmpty` from freeing the session mid-dial |
| `conferenceEnded` | `conference-end` (matching `ConferenceSid`) | The app's conference is over; `/start-session` cancels a dial that returns after this |
| `abandonedLegs` | `drainTtsQueue` fallback timer; cleared per leg by the next item on it or an event on a leg nothing waits on | CallSids whose announcement was given up on while it may still be playing |
| `lastActivityAt` | `getOrCreateSession` | Used by the idle sweep |
| `streamToken` | `/twiml/callee-join` (random, once per session) | Sent to Twilio as the `<Stream>` `token` parameter; `/media-stream` closes any `start` without it |

## Tests and verification

- No unit tests and no `npm test`.
- [`.claude/skills/verify-change/scenarios.cjs`](../.claude/skills/verify-change/scenarios.cjs)
  runs call-flow scenarios against a real server process with Twilio and ElevenLabs
  stubbed ([`stub-services.cjs`](../.claude/skills/verify-change/stub-services.cjs)).
  Twilio signature checks are skipped there (`SKIP_TWILIO_SIGNATURE_VALIDATION=true`).

## Running locally

See the README ("Running locally"): `npm install`, fill `.env` from `.env.example`,
`node server.js`, and an ngrok (or Railway) URL as `PUBLIC_BASE_URL` for real calls. Without
credentials, use the scenario harness.

## Sharp edges

- **Twilio callbacks are unreliable in order and timing.** `participant-join` can arrive
  after the dispatcher is already talking; `participant-leave` / `conference-end` can arrive
  after the session was freed. Rules that came out of review:
  - Teardown events must not recreate a session or reattach an ended `conferenceSid`
    (use `sessions[id]`, not `getOrCreateSession`).
  - "Dialed" is not "joined": `calleeCallSid` exists while the phone is still ringing. Use
    `calleeJoined` / `isCalleeInConference`, never the SID alone.
  - A ringing dispatcher leg is outside the conference, so ending the conference doesn't
    stop it. `cancelCalleeLeg` runs from `/end-call` and from `conference-end` (app leg
    dropped before an answer, no `/end-call` coming); otherwise the phone keeps ringing
    with nobody on the call, and an app retry dials a second time. `conference-end` sets
    `conferenceEnded`; `/start-session` checks it after `calls.create` returns and cancels
    a dial that lands after the app left (409), and `/twiml/callee-join` hangs up instead
    of starting a new conference. `dialPending` keeps the session from being freed
    while `calls.create` is in flight, so a `conference-end` in that window always finds it
    (leave → socket close → end would otherwise free it first and lose the end). A freed
    session is *not* proof the app left: `/start-session` writes to the live one. A second
    `/start-session` for the same call gets 409. If `conference-end` is lost entirely, a
    dial that lands after the app left rings until Twilio's dial timeout.
    A `conference-end` for a different `ConferenceSid` is ignored.
  - Twilio participant lookups are deduplicated and throttled (2 s); `/end-call` passes
    `force` so it never trusts a lookup that started before it.
- **`/media-stream` is authenticated per session.** The upgrade needs Twilio's signature
  (over `wss://<PUBLIC_BASE_URL host>/media-stream`, no params), and `start` must name an
  existing session (never `getOrCreateSession`), carry its `streamToken`, and match its
  dialed `calleeCallSid`. A new `<Stream>` must pass the `token` parameter or it is dropped.
- **Announcements, not `<Say>`.** Updating the live call's TwiML kills the media stream and
  transcription. Speak only through conference announcements (README explains why).
- **Conference status events:** `statusCallbackEvent` accepts only `start end join leave mute
  hold modify speaker announcement` (`CONFERENCE_STATUS_EVENTS`); `announcement` delivers both
  `announcement-end` and `announcement-fail`, and both must advance the TTS queue. Only the
  first participant's settings apply, so both legs send the same list.
- **Announcement callbacks carry no announcement ID**, only the leg's `CallSid` (absent if the
  participant already left), a `Timestamp` and a `SequenceNumber`. Exact redeliveries are
  dropped by `SequenceNumber`. The playing item tracks `pendingCallSids` and `startedAt`; an
  event counts only for a pending leg (a missing `CallSid` is credited to the only pending
  leg) and if not generated more than 2 s before the item started (a missing `Timestamp` is
  accepted). The queue advances when every leg has reported. The fallback timer is at least
  45 s and at least the item's play time (`playMs`: 1 s for the TwiML pause + mp3 bytes/16, 128 kbit/s)
  plus 15 s. If it gives up on an item anyway, its still-pending legs go into
  `session.abandonedLegs`; the next item on such a leg cuts the old audio off, and Twilio's
  end for the cut-off audio arrives late. So that item ignores the first event (with a
  `CallSid`) on that leg that arrives sooner than `playMs - 500` after Twilio accepted it for
  that leg. If that guess is wrong, the item waits for its own fallback instead of being cut
  off. A swallowed `announcement-fail` (`swallowedFail`) is reported as not delivered whether
  the item then completes normally or by fallback: it may have been the item's own failure.
  Known gap: a leg holds one abandoned mark, so if two cut-off audios end late on the same
  leg (needs a fallback plus a `both` item rejected on its second leg), the second end can
  still be credited to the next item.
- **Participant lookups:** a fetched participant is in the call only when `status` is
  `connected` (others: `queued`, `connecting`, `ringing`, `complete`, `failed`; there is no
  `left`).
- **One announcement at a time.** A second announcement truncates the first; always go
  through `enqueueTts`. If Twilio rejects an item that was played straight away,
  `enqueueTts` throws so its request can report it; a *queued* item that Twilio rejects
  (its request already got 200) is reported over the WebSocket instead, like
  `announcement-fail` (`speaking` error, plus `call-ending` `tts-failed` for the goodbye).
  The intro has no request waiting on it, so `playIntroMessage` reports its own failures the
  same way; and anything that got 200 but is dropped (`/end-call` clearing the queue) must be
  reported too, or the app shows it as delivered.
- **Twilio signs the exact URL.** `PUBLIC_BASE_URL` must match the domain in the TwiML App
  and callbacks, or every webhook gets 403.
- **Rate limits are per IP and in memory.** `/start-session` allows 5/min, which also limits
  local test loops (the harness starts a fresh server per scenario for this reason).
- **Node 24 required.** `node-app-attest` needs it; older Node fails at install or require.
- **Keep `REQUIRE_APP_ATTEST` off.** The iOS app is built on a free personal Apple team, so
  Debug builds can't attest and send only `X-App-Key`. Requiring attestation locks them out.
- **App shows "Failed to connect (20103)"**: the `/token` JWT was rejected because
  `TWILIO_API_KEY` doesn't belong to `TWILIO_ACCOUNT_SID` (wrong/deleted key, Test SID, or a
  subaccount key), or the Twilio account is suspended or out of funds.
- **Single instance only.** Sessions, challenges and limits are in memory.
- **Status callback names:** call `CallStatus` values are `queued`, `initiated`, `ringing`, `in-progress`,
  `completed`, `busy`, `no-answer`, `failed`, `canceled` (not "answered"). Conference events
  are `conference-start`, `participant-join`, `participant-leave`, `conference-end`,
  `announcement-end`, `announcement-fail`, ….
