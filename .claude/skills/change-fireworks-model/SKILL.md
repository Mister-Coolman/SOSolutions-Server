---
name: change-fireworks-model
description: Change the Fireworks model or prompt used for photo descriptions, or fix reasoning/thinking output leaking into results. Spans both repos - the app picks the model and prompt, the server proxies and sanitizes. Use for model swaps, prompt edits, empty or preamble-filled descriptions.
---

# Change the Fireworks model or prompt

This has been the most frequent change across both repos (Qwen3 → Kimi → Qwen 3.6 Plus →
DeepSeek; `enable_thinking` vs `reasoning_effort`; reasoning stripping added then removed on
the request side).

## Who owns what

| Piece | Repo / location |
| --- | --- |
| Model name | Server: `server.js`, `FIREWORKS_PHOTO_MODEL` (overridable via env var) |
| Prompt, `max_tokens`, `temperature`, reasoning params | Server: `server.js`, `FIREWORKS_PHOTO_PROMPT` & `buildFireworksPhotoRequest` |
| Parsing to 3 focused suggestions + `"AI photo description:"` disclaimer | Server: `server.js`, `parsePhotoDescriptions` |
| Auth, rate limit, upstream call, legacy `{ messages }` compat | Server: `POST /fireworks/chat` |
| Removing `reasoning_content` / `reasoning` / `thinking` from responses | Server: `stripReasoningFromResponse` |
| Sending the base64 image & rendering the 3 suggestions | App: `SOSolutions/Camera Testing/FireworksService.swift`, `SOSolutions/Chat/ChatViewTest.swift` |

Model, prompt, request parameters, and the `"AI photo description:"` disclaimer all live on
the server, so **model and prompt changes are server-only** and take effect immediately on
deploy without an app release. Any client-supplied prompt or model is ignored.

## Steps

1. Check the model's Fireworks docs for its reasoning control (`reasoning_effort`, `enable_thinking`, or none) and whether it accepts images. Don't send a parameter the model rejects; Fireworks returns 400.
2. App: change `modelName` and the reasoning parameter together, and update the comment next to it (it has drifted before) and the README tech-stack row.
3. Server, only if responses contain a new reasoning field: add it to `REASONING_RESPONSE_FIELDS`.
4. Keep the output contract: a numbered list of three descriptions; the app adds the "AI-generated description" disclaimer.

## Verify

- Server: `node --check server.js`. To check sanitizing, call `stripReasoningFromResponse` with a sample response in a one-off `node -e` and save the output to `.verification/`.
- A real Fireworks call needs `FIREWORKS_API_KEY` (not available in cloud sessions) and an image. List "take a photo on a device; three relevant suggestions appear, no preamble" as a manual check.
