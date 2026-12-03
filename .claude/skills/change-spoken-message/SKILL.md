---
name: change-spoken-message
description: Change what the dispatcher hears - the intro, the goodbye, reply playback, ElevenLabs voices, or TTS queue timing. Use for edits to playIntroMessage, /end-call's goodbye text, voice IDs, announcement pauses, or the playback queue.
---

# Change what the dispatcher hears

History: intro text and contents (callback number moved from intro to goodbye), voice IDs,
the queue (`announcement-end`/`-fail`, fallback timer) and the pre-play pause have each changed
several times. They all live in `server.js`.

## Where things are

| Change | Location |
| --- | --- |
| Intro wording / contents | `playIntroMessage` (uses `session.callerLocation` via `cleanLocation`) |
| Goodbye wording / callback number | `POST /end-call` (`text = 'The caller is ending the call.'…`) |
| Voices | env `ELEVENLABS_VOICE_ID` (intro + replies), `ELEVENLABS_GOODBYE_VOICE_ID` (goodbye). Change the env var on Railway, not code, unless adding a new voice role. |
| Synthesis model / request | `synthesizeToAnnounceUrl` (`model_id`) |
| Pause before audio | `GET /tts-twiml/:file` (`<Pause>` then `<Play>`) |
| Queue / fallback timing | `drainTtsQueue` (`fallbackMs`, `abandonedLegs`/`staleLegs`), `/conference-events` announcement branch (`announcement-end`/`-fail`, `pendingCallSids`); `synthesizeToAnnounceUrl` returns `playMs`, so update it if the `<Pause>` or the mp3 format changes |

## Rules

- Speak only via `enqueueTts` (conference announcements). Never update the live call with `<Say>`; it kills the media stream and transcription.
- Keep the intro short and front-load the key fact (hearing-impaired caller, text relay). Dispatchers hang up on long silence or confusing audio.
- Don't add personal data to spoken text beyond what the app sends for that purpose (location, callback number).
- A new voice role means a new optional env var with a fallback, plus `.env.example` and README "Environment" rows.

## Verify

1. `node .claude/skills/verify-change/scenarios.cjs intro` and `goodbye`-related scenarios (`reply-after-answer-then-rejected-during-goodbye` checks the goodbye text).
2. Update the expected text in those scenarios if the wording changed on purpose, and add a scenario for new behaviour.
3. Real audio (voice choice, clipping, pacing) can't be checked in the cloud: list it as a manual check on a real call in the PR.
