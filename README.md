# SOSolutions — Server

Node.js backend for [SOSolutions](https://github.com/Mister-Coolman/SOSolutions), an iOS app
that lets deaf and hard-of-hearing users hold a live 911 call by text.

The server bridges a real voice call to a text interface: it transcribes the dispatcher's
speech for the user, and speaks the user's typed replies back to the dispatcher — without
either side needing special equipment or a relay service.

## How a call works

Each call is a **session**, keyed by a client-generated `sessionId`. A session owns a Twilio
conference (`room_<sessionId>`) with two legs:

| Leg | Who | Media stream? |
| --- | --- | --- |
| `app-<sessionId>` | The user, joined through the Twilio Voice SDK | No |
| `callee-<sessionId>` | The 911 dispatcher, dialed outbound over PSTN | Yes — inbound track only |

1. The client requests a token (`GET /token`) and opens a WebSocket to `/app`.
2. `POST /start-session` dials the dispatcher, whose TwiML (`/twiml/callee-join`) starts a
   `<Stream>` on that leg and joins the conference.
3. Dispatcher audio arrives at `/media-stream` and is forwarded to **Deepgram**
   (`nova-2-phonecall`, μ-law 8 kHz, interim results on). Transcripts are pushed to the
   client over its WebSocket as they arrive.
4. When the dispatcher joins, the server speaks an intro announcing that the caller is
   hearing-impaired, gives their location if available, and asks the dispatcher not to hang up.
5. `POST /speak` synthesizes the user's typed text with **ElevenLabs**, writes an MP3 to
   disk, and plays it into the call as a **conference announcement** aimed at the
   dispatcher's participant.
6. `POST /end-call` speaks a closing message with a callback number, then tells the client
   to disconnect once that message has finished playing.

**Only the dispatcher's leg is transcribed.** The stream is declared on `/twiml/callee-join`
with `track: 'inbound_track'`, and `/media-stream` drops any stream whose `role` parameter
isn't `callee`. The user's own microphone is never sent to Deepgram.

## Why announcements instead of `<Say>`

The obvious way to speak text into a live call is to update the call with `<Say>` TwiML.
That approach breaks this app.

Updating an in-progress call replaces its current TwiML, which ends the `<Connect><Stream>`
carrying audio to the server. The transcription WebSocket dies the moment the first reply is
spoken, and the call can't recover — mid-emergency.

Conference announcements don't have this problem. Calling

```js
client.conferences(conferenceSid).participants(callSid).update({ announceUrl })
```

plays audio to a participant *without* redirecting their call leg, so the media stream and
the Deepgram connection survive the entire call no matter how many replies are spoken.

## The playback queue

Announcements can't overlap — a second one issued while the first is playing truncates it.
The server serializes them:

- Audio is generated **before** the item is enqueued, so there's no synthesis delay at play time.
- `drainTtsQueue()` plays one item and sets `announcementPlaying`.
- Twilio's `announcement-end` (played) or `announcement-fail` (couldn't play) conference event,
  once from every leg the item was sent to, releases the lock and advances the queue. A failure
  is reported to the app; a failed goodbye still ends the call.
- If that event never arrives, a fallback timer (`max(45s, words × 150ms + 7s)`) unblocks the
  queue anyway, so a dropped webhook can't wedge a call permanently.
- `/end-call` clears anything pending — once the user is leaving, only the goodbye matters —
  and flags its item `endCallAfter` so the client is told to hang up after it plays.

Each announcement is served as TwiML with a 1.5-second `<Pause>` before `<Play>`, which
prevents the leading audio from being clipped as the announcement starts.

## API

### HTTP

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/token` | Twilio Voice SDK access token (`VoiceGrant`, 1-hour TTL) |
| `POST` | `/start-session` | Dial the dispatcher and create the conference |
| `POST` | `/speak` | Synthesize text and queue it for playback (`target`: `callee`, `app`, `both`) |
| `POST` | `/end-call` | Speak a closing message, then signal the client to disconnect |
| `POST` | `/mute` | Mute or unmute a conference participant |
| `POST` | `/twiml/app-join` | TwiML for the client's conference leg |
| `POST` | `/twiml/callee-join` | TwiML for the dispatcher's leg — starts the media stream |
| `POST` | `/conference-events` | Twilio conference status callbacks |
| `POST` | `/call-status` | Twilio call status callbacks |
| `GET` | `/tts/:file` | Serve a generated MP3 |
| `GET` | `/tts-twiml/:file` | TwiML wrapper Twilio fetches for an announcement |

### WebSocket

| Path | Direction | Purpose |
| --- | --- | --- |
| `/app?sessionId=…` | Client ↔ server | Transcripts, call status, conference and speaking events |
| `/media-stream` | Twilio → server | Dispatcher audio, forwarded to Deepgram. Requires a valid `X-Twilio-Signature` on the upgrade and a `start` whose `token` parameter matches the one `/twiml/callee-join` issued for that session; anything else is closed |

Both are kept alive with a 20-second ping/pong heartbeat; unresponsive sockets are terminated. Messages over 64 KB close the socket, and at most 20 media streams may be open at once.

## Security

- **App routes** (`/token`, `/start-session`, `/speak`, `/end-call`, `/mute`, `/fireworks/chat`, `/sessions/:id`, WebSocket `/app`) require the `X-App-Key` header to match `APP_API_KEY`. Requests without it get `401`.
- **Twilio webhooks** (`/twiml/*`, `/conference-events`, `/call-status`) require a valid `X-Twilio-Signature`. Twilio signs the exact URL it calls, so the TwiML App voice URL must use the same domain as `PUBLIC_BASE_URL`.
- **Dialing** only allows valid E.164 numbers that start with one of `ALLOWED_DIAL_PREFIXES`. Also restrict Twilio's [Voice Geographic Permissions](https://console.twilio.com/us1/develop/voice/settings/geo-permissions) to the countries you need.
- **Rate limits** per IP: `/token` 10/min, `/start-session` 5/min, `/fireworks/chat` 10/min.
- The app key ships inside the app binary, so it stops casual abuse but not a determined attacker. Rotate it if it leaks.

### App Attest

[App Attest](https://developer.apple.com/documentation/devicecheck/establishing-your-app-s-integrity) proves a request came from a genuine copy of the app on a real Apple device, which the bundled `APP_API_KEY` alone can't.

1. The app gets a single-use challenge from `GET /attest/challenge`, creates a device key, and sends Apple's attestation to `POST /attest/register`. This happens once per install.
2. To get a session, the app signs a fresh challenge with that key and sends it to `POST /attest/session`, which returns a bearer token valid for 4 hours.
3. With `REQUIRE_APP_ATTEST=true`, every app route and the `/app` WebSocket need `Authorization: Bearer <token>` in addition to `X-App-Key`.

Rollout: set `APPLE_TEAM_ID` and `APP_BUNDLE_ID` first and ship the app update. Turn on `REQUIRE_APP_ATTEST` once every user has that build. Simulators don't support App Attest, so they stop working once it's required.

Device keys are stored in `APP_ATTEST_STORE_PATH`. Railway's filesystem is wiped on redeploy, so mount a volume and point this at it. If keys are lost, the app attests a new key automatically. Session tokens are signed with a key derived from `TWILIO_AUTH_TOKEN`, so they stay valid across restarts; rotating the auth token invalidates them.

## Running locally

```bash
npm install
cp .env.example .env    # fill in credentials
node server.js
```

Twilio needs a publicly reachable URL for webhooks and media streams. For local development:

```bash
ngrok http 3000
# set PUBLIC_BASE_URL to the https forwarding address
```

The server exits at startup and lists every missing variable if any required one is unset.

### Environment

See `.env.example`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Yes | Twilio REST client |
| `TWILIO_API_KEY`, `TWILIO_API_SECRET`, `TWIML_APP_SID` | Yes | Voice SDK access tokens (`/token`) |
| `TWILIO_PHONE_NUMBER` | Yes | Caller ID for the outbound dispatcher leg (legacy name `TWILIO_NUMBER` also accepted) |
| `PUBLIC_BASE_URL` | Yes | Public https URL for Twilio webhooks and media streams (legacy name `NGROK_URL` also accepted) |
| `DEEPGRAM_API_KEY` | Yes | Speech-to-text |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` | Yes | Text-to-speech for the intro and replies |
| `ELEVENLABS_GOODBYE_VOICE_ID` | No | Voice for the end-of-call message; defaults to `ELEVENLABS_VOICE_ID` |
| `FIREWORKS_API_KEY` | Yes | Image descriptions (`/fireworks/chat`) |
| `APP_API_KEY` | Yes | Shared key the iOS app sends as `X-App-Key` on HTTP routes and the `/app` WebSocket. Generate with `openssl rand -hex 32` |
| `ALLOWED_DIAL_PREFIXES` | No | Comma-separated E.164 prefixes `/start-session` may dial. Default `+1` |
| `SKIP_TWILIO_SIGNATURE_VALIDATION` | No | `true` disables Twilio signature checks. Local debugging only |
| `TTS_FALLBACK_MS` | No | Overrides the announcement fallback timer (ms). Test harness only; leave unset |
| `APPLE_TEAM_ID`, `APP_BUNDLE_ID` | No | Enable App Attest (`/attest/*` routes). Bundle ID is `SOSolutions.SOSolutions` |
| `REQUIRE_APP_ATTEST` | No | `true` makes every app request also need an App Attest bearer token |
| `APP_ATTEST_ALLOW_DEVELOPMENT` | No | `true` accepts development attestations from Xcode builds |
| `APP_ATTEST_STORE_PATH` | No | JSON file for attested device keys. Default `./data/app-attest-keys.json` |
| `PORT` | No | Defaults to `3000` |

## Housekeeping

Generated MP3s are written to `tmp-tts/` and deleted after ten minutes. Sessions are removed
once their client socket, both call legs, and all media streams are gone.

## Deployment

Hosted on **Railway**, deployed from `main`.

## Related

- [SOSolutions](https://github.com/Mister-Coolman/SOSolutions) — iOS client (Swift)
