// Preloaded into server.js (node -r) by scenarios.cjs. Replaces the Twilio REST
// client and the ElevenLabs HTTP call with fakes that record what the server
// asked for, so call flows can be exercised with no real credentials or calls.
//
// The parent process talks to this over IPC:
//   'events'                      -> replies with every recorded call so far
//   { inConf: ['CF..:CA..'] }     -> participants Twilio should report as joined
//   { fetchDelayMs: n }           -> delay participant lookups (simulate slow Twilio)
//   { participantStatus: 's' }    -> status Twilio reports for those participants (default 'connected')
//   { failAnnounce: n }           -> reject the next n announceUrl updates (Twilio 5xx)
//   { createDelayMs: n }          -> delay calls.create (a slow dial to the dispatcher)
//   { failTts: n }                -> fail the next n ElevenLabs requests (HTTP 500)
//   { fallbackMs: n }             -> fallback timer of n ms for items started from now on (0 = default)
const Module = require('module');
const http = require('http');

// Signature checks are off in this harness, so only accept connections from this
// machine: bind server.listen(port) to 127.0.0.1 instead of all interfaces.
const originalListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, ...rest) {
  if (typeof port === 'string' || typeof port === 'number') {
    if (typeof rest[0] !== 'string') return originalListen.call(this, port, '127.0.0.1', ...rest);
  }
  return originalListen.call(this, port, ...rest);
};

const events = [];
let inConference = [];
let fetchDelayMs = 0;
let participantStatus = 'connected';
let failAnnounce = 0;
let createDelayMs = 0;
let failTts = 0;
let fireworksContent = null;

const originalLoad = Module._load;
Module._load = function (request) {
  const mod = originalLoad.apply(this, arguments);
  if (request === 'axios') {
    const stubPost = async (url, data, config) => {
      if (String(url).includes('api.fireworks.ai')) {
        events.push(['fireworks', data]);
        return {
          data: {
            choices: [
              {
                message: {
                  content: fireworksContent ?? [
                    '1. One person seated on floor with visible bleeding on left forearm.',
                    '2. Broken glass scattered on kitchen floor near an overturned chair.',
                    '3. Injured person on kitchen floor surrounded by broken glass.',
                  ].join('\n'),
                  reasoning_content: 'internal trace that must be stripped',
                },
              },
            ],
          },
        };
      }
      return mod.post(url, data, config);
    };
    return Object.assign(function (...args) { return mod.apply(this, args); }, mod, { post: stubPost });
  }
  if (request !== 'twilio') return mod;

  const fakeTwilio = function () {
    const calls = (sid) => ({
      update: async (opts) => {
        events.push(['calls.update', sid, opts.status]);
        return {};
      },
    });
    calls.create = async (opts) => {
      if (createDelayMs) await new Promise((r) => setTimeout(r, createDelayMs));
      events.push(['calls.create', opts.to]);
      return { sid: 'CA_callee' };
    };
    return {
      calls,
      conferences: (conferenceSid) => ({
        update: async (opts) => {
          events.push(['conference.update', conferenceSid, opts.status]);
          return {};
        },
        participants: (callSid) => ({
          update: async (opts) => {
            if (opts.announceUrl && failAnnounce > 0) {
              failAnnounce--;
              events.push(['participant.update.failed', callSid, opts]);
              const err = new Error('Service Unavailable');
              err.status = 503;
              throw err;
            }
            events.push(['participant.update', callSid, opts]);
            return {};
          },
          fetch: async () => {
            events.push(['participant.fetch', conferenceSid, callSid]);
            // The answer is decided when the request is sent; delivery can lag.
            const joined = inConference.includes(`${conferenceSid}:${callSid}`);
            if (fetchDelayMs) await new Promise((r) => setTimeout(r, fetchDelayMs));
            if (joined) return { status: participantStatus };
            const err = new Error('not found');
            err.status = 404;
            throw err;
          },
        }),
      }),
    };
  };
  // Keep twilio.twiml, twilio.validateRequest, twilio.jwt, etc.
  return Object.assign(fakeTwilio, mod);
};

const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).includes('api.elevenlabs.io')) {
    const payload = JSON.parse(opts.body);
    events.push(['tts', payload.text, payload.voice_settings || null]);
    if (failTts > 0) {
      failTts--;
      return new Response('stub failure', { status: 500 });
    }
    return new Response(Buffer.from('ID3-fake-mp3'), { status: 200 });
  }
  return realFetch(url, opts);
};

process.on('message', (msg) => {
  if (msg === 'events') return process.send(events);
  if (msg && typeof msg === 'object') {
    if (Array.isArray(msg.inConf)) inConference = msg.inConf;
    if (typeof msg.fetchDelayMs === 'number') fetchDelayMs = msg.fetchDelayMs;
    if (typeof msg.participantStatus === 'string') participantStatus = msg.participantStatus;
    if (typeof msg.failAnnounce === 'number') failAnnounce = msg.failAnnounce;
    if (typeof msg.createDelayMs === 'number') createDelayMs = msg.createDelayMs;
    if (typeof msg.failTts === 'number') failTts = msg.failTts;
    if ('fireworksContent' in msg) fireworksContent = msg.fireworksContent;
    // Shortens drainTtsQueue's fallback timer for items started from now on (0 = default).
    if (typeof msg.fallbackMs === 'number') process.env.TTS_FALLBACK_MS = msg.fallbackMs ? String(msg.fallbackMs) : '';
  }
});
