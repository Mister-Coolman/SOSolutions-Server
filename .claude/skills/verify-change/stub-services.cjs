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
//   { dgOpenDelayMs: n }          -> delay Deepgram waitForOpen() by n ms
//   { dgFailConnect: n }          -> fail the next n Deepgram connect attempts
//   { dgDrop: true }              -> forcefully drop the current open Deepgram connection
//   { dgTranscript: 'text' }      -> emit a final Deepgram Results transcript on the active connection
//   { dgReconnectBaseMs: n }      -> sets DEEPGRAM_RECONNECT_BASE_MS (0 = default 1000ms)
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
let dgOpenDelayMs = 0;
let dgFailConnect = 0;
let dgNextId = 1;
let activeDg = null;

function createFakeDeepgramSocket() {
  const id = dgNextId++;
  const handlers = {};
  let open = false;
  let closed = false;
  let openTimer = null;
  let resolveOpen = null;
  let rejectOpen = null;
  const openPromise = new Promise((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  // Prevent unhandled rejection if caller checks via error handler instead of waitForOpen.
  openPromise.catch(() => {});

  const sock = {
    id,
    on(event, fn) {
      handlers[event] = fn;
    },
    connect() {
      events.push(['dg.connect', id]);
      const finish = () => {
        openTimer = null;
        if (closed) return;
        if (dgFailConnect > 0) {
          dgFailConnect--;
          closed = true;
          const err = new Error('stub deepgram connect failure');
          events.push(['dg.connect.failed', id]);
          if (handlers.error) handlers.error(err);
          rejectOpen(err);
          return;
        }
        open = true;
        activeDg = sock;
        events.push(['dg.open', id]);
        if (handlers.open) handlers.open();
        resolveOpen(sock);
      };
      if (dgOpenDelayMs > 0) {
        openTimer = setTimeout(finish, dgOpenDelayMs);
      } else {
        openTimer = setImmediate(finish);
      }
      return sock;
    },
    waitForOpen() {
      return openPromise;
    },
    sendMedia(buf) {
      if (!open || closed) throw new Error('Socket is not open.');
      const preview = buf.length <= 64 ? buf.toString('utf8') : buf.subarray(0, 16).toString('utf8');
      events.push(['dg.media', id, buf.length, preview]);
    },
    sendCloseStream() {
      if (open && !closed) events.push(['dg.closeStream', id]);
    },
    close() {
      if (closed) return;
      closed = true;
      open = false;
      if (openTimer) {
        clearTimeout(openTimer);
        clearImmediate(openTimer);
        openTimer = null;
      }
      if (activeDg === sock) activeDg = null;
      events.push(['dg.close', id]);
      if (handlers.close) handlers.close({ code: 1000 });
    },
    finish() {
      sock.close();
    },
    _drop() {
      if (closed) return;
      closed = true;
      open = false;
      if (activeDg === sock) activeDg = null;
      events.push(['dg.dropped', id]);
      if (handlers.error) handlers.error(new Error('stub deepgram drop'));
      if (handlers.close) handlers.close({ code: 1006 });
    },
    _emitTranscript(transcript) {
      if (!open || closed || !handlers.message) return;
      handlers.message({
        type: 'Results',
        is_final: true,
        channel: { alternatives: [{ transcript, confidence: 0.99 }] },
      });
    },
  };
  return sock;
}

const originalLoad = Module._load;
Module._load = function (request) {
  const mod = originalLoad.apply(this, arguments);
  if (request === '@deepgram/sdk') {
    class FakeDeepgramClient {
      constructor() {
        this.listen = {
          v1: {
            createConnection: async (opts) => {
              events.push(['dg.create', opts && opts.reconnectAttempts]);
              return createFakeDeepgramSocket();
            },
          },
        };
      }
    }
    return Object.assign({}, mod, { DeepgramClient: FakeDeepgramClient });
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
    // Shortens drainTtsQueue's fallback timer for items started from now on (0 = default).
    if (typeof msg.fallbackMs === 'number') process.env.TTS_FALLBACK_MS = msg.fallbackMs ? String(msg.fallbackMs) : '';
    if (typeof msg.dgOpenDelayMs === 'number') dgOpenDelayMs = msg.dgOpenDelayMs;
    if (typeof msg.dgFailConnect === 'number') dgFailConnect = msg.dgFailConnect;
    if (msg.dgDrop && activeDg) activeDg._drop();
    if (typeof msg.dgTranscript === 'string' && activeDg) activeDg._emitTranscript(msg.dgTranscript);
    if (typeof msg.dgReconnectBaseMs === 'number') {
      process.env.DEEPGRAM_RECONNECT_BASE_MS = msg.dgReconnectBaseMs ? String(msg.dgReconnectBaseMs) : '';
    }
  }
});
