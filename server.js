require('dotenv').config();

const express = require('express');
const axios = require('axios');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const twilio = require('twilio');
const { DeepgramClient } = require('@deepgram/sdk');
const { verifyAttestation, verifyAssertion } = require('node-app-attest');

const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));
const smallJson = express.json({ limit: '100kb' });
const imageJson = express.json({ limit: '20mb' });
app.use((req, res, next) => (req.path === '/fireworks/chat' ? imageJson : smallJson)(req, res, next));

const server = http.createServer(app);
// Twilio media frames and app messages are small; the ws default (100 MB) is not.
const WS_MAX_PAYLOAD = 64 * 1024;
const wss = new WebSocket.Server({ server, maxPayload: WS_MAX_PAYLOAD, verifyClient: verifyWsUpgrade });

const ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_API_KEY = process.env.TWILIO_API_KEY;
const TWILIO_API_SECRET = process.env.TWILIO_API_SECRET;
const TWIML_APP_SID = process.env.TWIML_APP_SID;
const TWILIO_PHONE_NUMBER = process.env.TWILIO_PHONE_NUMBER || process.env.TWILIO_NUMBER;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || process.env.NGROK_URL || '').replace(/\/$/, '');
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID;
const ELEVENLABS_GOODBYE_VOICE_ID = process.env.ELEVENLABS_GOODBYE_VOICE_ID || ELEVENLABS_VOICE_ID;
const FIREWORKS_API_KEY = process.env.FIREWORKS_API_KEY;
const APP_API_KEY = process.env.APP_API_KEY;
const ALLOWED_DIAL_PREFIXES = (process.env.ALLOWED_DIAL_PREFIXES || '+1')
  .split(',')
  .map((prefix) => prefix.trim())
  .filter(Boolean);
const SKIP_TWILIO_SIGNATURE_VALIDATION = process.env.SKIP_TWILIO_SIGNATURE_VALIDATION === 'true';
const APPLE_TEAM_ID = process.env.APPLE_TEAM_ID;
const APP_BUNDLE_ID = process.env.APP_BUNDLE_ID;
const APP_ATTEST_ENABLED = !!(APPLE_TEAM_ID && APP_BUNDLE_ID);
const REQUIRE_APP_ATTEST = process.env.REQUIRE_APP_ATTEST === 'true';
const APP_ATTEST_ALLOW_DEVELOPMENT = process.env.APP_ATTEST_ALLOW_DEVELOPMENT === 'true';
const APP_ATTEST_STORE_PATH =
  process.env.APP_ATTEST_STORE_PATH || path.join(__dirname, 'data', 'app-attest-keys.json');
const PORT = process.env.PORT || 3000;

const REQUIRED_ENV = {
  TWILIO_ACCOUNT_SID: ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: AUTH_TOKEN,
  TWILIO_API_KEY,
  TWILIO_API_SECRET,
  TWIML_APP_SID,
  TWILIO_PHONE_NUMBER,
  PUBLIC_BASE_URL,
  DEEPGRAM_API_KEY,
  ELEVENLABS_API_KEY,
  ELEVENLABS_VOICE_ID,
  FIREWORKS_API_KEY,
  APP_API_KEY,
};
const missingEnv = Object.keys(REQUIRED_ENV).filter((name) => !REQUIRED_ENV[name]);
if (missingEnv.length) {
  console.error(`Missing required env vars: ${missingEnv.join(', ')}`);
  process.exit(1);
}
if (REQUIRE_APP_ATTEST && !APP_ATTEST_ENABLED) {
  console.error('REQUIRE_APP_ATTEST=true needs APPLE_TEAM_ID and APP_BUNDLE_ID');
  process.exit(1);
}

const client = twilio(ACCOUNT_SID, AUTH_TOKEN);
const deepgram = new DeepgramClient(DEEPGRAM_API_KEY);

// -------------------- Request authentication --------------------

function safeEqual(a, b) {
  const aBuf = Buffer.from(String(a || ''));
  const bBuf = Buffer.from(String(b || ''));
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

// Every app request must send X-App-Key: <APP_API_KEY>. With REQUIRE_APP_ATTEST
// it must also send Authorization: Bearer <token from POST /attest/session>.
function isAuthorizedClient(headers) {
  if (!safeEqual(headers['x-app-key'], APP_API_KEY)) return false;
  if (!REQUIRE_APP_ATTEST) return true;
  const match = /^Bearer (.+)$/.exec(headers.authorization || '');
  return !!(match && verifyAttestSessionToken(match[1]));
}

function requireClientAuth(req, res, next) {
  if (!isAuthorizedClient(req.headers)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Routes called by Twilio must carry a valid X-Twilio-Signature.
// Twilio signs the exact public URL it requested, so PUBLIC_BASE_URL must match
// the domain configured in Twilio (TwiML App voice URL, callbacks).
function requireTwilioSignature(req, res, next) {
  if (SKIP_TWILIO_SIGNATURE_VALIDATION) return next();
  const signature = req.get('x-twilio-signature');
  const url = `${PUBLIC_BASE_URL}${req.originalUrl}`;
  if (!signature || !twilio.validateRequest(AUTH_TOKEN, signature, url, req.body || {})) {
    console.warn(`Rejected Twilio webhook with invalid signature: ${req.method} ${req.path}`);
    return res.sendStatus(403);
  }
  next();
}

// Twilio signs the Media Streams WebSocket handshake: the <Stream> url, no params.
function isValidMediaStreamSignature(req) {
  if (SKIP_TWILIO_SIGNATURE_VALIDATION) return true;
  const signature = req.headers['x-twilio-signature'];
  if (!signature) return false;
  const host = new URL(PUBLIC_BASE_URL).host;
  return [`wss://${host}/media-stream`, `https://${host}/media-stream`].some((url) =>
    twilio.validateRequest(AUTH_TOKEN, signature, url, {})
  );
}

const MAX_MEDIA_STREAMS = 20;
const MEDIA_STREAM_START_TIMEOUT_MS = 10_000;
let openMediaStreams = 0;

function verifyWsUpgrade({ req }) {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    return false;
  }
  if (pathname !== '/media-stream') return true;
  if (openMediaStreams >= MAX_MEDIA_STREAMS) {
    console.warn('Rejected media stream: too many open streams');
    return false;
  }
  if (!isValidMediaStreamSignature(req)) {
    console.warn('Rejected media stream with invalid Twilio signature');
    return false;
  }
  return true;
}

function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const count = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, count);
    if (count > max) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    next();
  };
}

const tokenLimiter = rateLimit({ windowMs: 60_000, max: 10 });
const dialLimiter = rateLimit({ windowMs: 60_000, max: 5 });
const fireworksLimiter = rateLimit({ windowMs: 60_000, max: 10 });

const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

function isAllowedDialTarget(to) {
  return (
    typeof to === 'string' &&
    E164_PATTERN.test(to) &&
    ALLOWED_DIAL_PREFIXES.some((prefix) => to.startsWith(prefix))
  );
}

// -------------------- App Attest --------------------
/*
 * 1. GET  /attest/challenge                         -> { challenge } (single use, 5 min)
 * 2. POST /attest/register { keyId, attestation, challenge }  -> stores the device key
 * 3. POST /attest/session  { keyId, assertion, challenge }    -> { token, expiresIn }
 * The token is an HMAC-signed bearer token checked by requireClientAuth.
 */

const ATTEST_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const ATTEST_SESSION_TTL_MS = 4 * 60 * 60 * 1000;
// Derived from the Twilio auth token (never shipped in the app) so tokens survive restarts.
const attestSessionSecret = crypto.createHmac('sha256', AUTH_TOKEN).update('app-attest-session').digest();
const attestChallenges = new Map(); // challenge -> expiresAt
const attestKeys = loadAttestKeys(); // keyId -> { publicKey, signCount, environment }

function loadAttestKeys() {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(APP_ATTEST_STORE_PATH, 'utf8'))));
  } catch {
    return new Map();
  }
}

function saveAttestKeys() {
  fs.mkdirSync(path.dirname(APP_ATTEST_STORE_PATH), { recursive: true });
  const tmpPath = `${APP_ATTEST_STORE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(attestKeys)));
  fs.renameSync(tmpPath, APP_ATTEST_STORE_PATH);
}

// Keys from development builds stop working once APP_ATTEST_ALLOW_DEVELOPMENT is turned off.
function getUsableAttestKey(keyId) {
  const stored = keyId && attestKeys.get(keyId);
  if (!stored) return null;
  if (stored.environment !== 'production' && !APP_ATTEST_ALLOW_DEVELOPMENT) return null;
  return stored;
}

function consumeAttestChallenge(challenge) {
  const expiresAt = attestChallenges.get(challenge);
  attestChallenges.delete(challenge);
  return !!expiresAt && expiresAt > Date.now();
}

function signAttestSessionToken(keyId) {
  const payload = Buffer.from(
    JSON.stringify({ keyId, exp: Date.now() + ATTEST_SESSION_TTL_MS })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', attestSessionSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAttestSessionToken(token) {
  const [payload, sig] = String(token).split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', attestSessionSecret).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.exp > Date.now() && getUsableAttestKey(data.keyId) ? data : null;
  } catch {
    return null;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [challenge, expiresAt] of attestChallenges) {
    if (expiresAt <= now) attestChallenges.delete(challenge);
  }
}, 60_000).unref();

const attestLimiter = rateLimit({ windowMs: 60_000, max: 20 });

// sessionId -> session state
const sessions = Object.create(null);
/*
sessions[sessionId] = {
  sessionId,
  roomName,
  conferenceSid,
  appCallSid,
  calleeCallSid,
  appParticipantLabel,
  calleeParticipantLabel,
  appWs,
  streams: {
    [callSid]: { ws, streamSid, role, deepgramLive }
  },
  lastActivityAt
}
*/

const ttsDir = path.join(__dirname, 'tmp-tts');
fs.mkdirSync(ttsDir, { recursive: true });

function nowIso() {
  return new Date().toISOString();
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Older app builds send "Unknown location" when location is unavailable;
// treat that (and blanks) as no location so the intro skips it.
function cleanLocation(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.toLowerCase() === 'unknown location') return null;
  return value;
}

function getOrCreateSession(sessionId) {
  if (!sessionId) throw new Error('sessionId required');
  if (!sessions[sessionId]) {
    sessions[sessionId] = {
      sessionId,
      roomName: `room_${sessionId}`,
      conferenceSid: null,
      appCallSid: null,
      calleeCallSid: null,
      appParticipantLabel: `app-${sessionId}`,
      calleeParticipantLabel: `callee-${sessionId}`,
      appWs: null,
      streams: {},
      lastActivityAt: Date.now(),
      callerNumber: null,
      callerLocation: null,
      introPlayed: false,
      calleeJoined: false, // dispatcher has actually joined the conference
      ending: false,       // caller hung up; goodbye in progress
      ttsQueue: [],
      announcementPlaying: false,
      announcementSeqs: new Set(), // '<ConferenceSid>:<SequenceNumber>' of announcement callbacks seen
      conferenceEnded: false, // set by conference-end; /start-session cancels a dial that lands after it
      dialPending: false, // /start-session's calls.create in flight: keeps the session from being freed
      abandonedLegs: new Set(), // CallSids the fallback timer gave up on (an announcement may still play)
      currentlyPlayingItem: null,
    };
  }
  sessions[sessionId].lastActivityAt = Date.now();
  return sessions[sessionId];
}

// Whether the dispatcher is in the conference. Trusts the participant-join
// webhook when it has arrived; otherwise asks Twilio, since that webhook can
// lag behind the dispatcher actually joining.
const CALLEE_LOOKUP_MIN_INTERVAL_MS = 2000;

async function isCalleeInConference(session, { force = false } = {}) {
  if (session.calleeJoined) return true;
  if (!session.conferenceSid || !session.calleeCallSid) return false;

  // At most one Twilio lookup in flight per session, and a "not joined"
  // answer is reused briefly, so repeated registrations or requests can't
  // flood Twilio while the dispatcher is still ringing.
  if (session.calleeLookup) {
    const joined = await session.calleeLookup;
    // Hang-up (force) must not trust a lookup that started before it: the
    // dispatcher may have answered since. Re-check with a fresh lookup.
    if (joined || !force) return joined;
    if (session.calleeJoined) return true;
    if (!session.conferenceSid || !session.calleeCallSid) return false;
    if (session.calleeLookup) return session.calleeLookup; // started after ours: fresh enough
  } else if (!force && Date.now() - (session.calleeLookupAt || 0) < CALLEE_LOOKUP_MIN_INTERVAL_MS) {
    return false;
  }
  return startCalleeLookup(session);
}

// Starts a Twilio participant lookup and records it as the session's
// in-flight lookup until it settles.
function startCalleeLookup(session) {
  const { conferenceSid, calleeCallSid } = session;
  session.calleeLookupAt = Date.now();
  const lookup = (async () => {
    try {
      const participant = await client
        .conferences(conferenceSid)
        .participants(calleeCallSid)
        .fetch();
      // A leave/end event may have landed while we waited; don't overwrite it.
      if (session.conferenceSid !== conferenceSid || session.calleeCallSid !== calleeCallSid) {
        return session.calleeJoined;
      }
      // Participant status: queued, connecting, ringing, connected, complete, failed.
      if (participant && participant.status === 'connected') {
        session.calleeJoined = true;
        return true;
      }
    } catch (err) {
      if (err.status !== 404) console.error('participant lookup error:', err.message);
    }
    return false;
  })();
  session.calleeLookup = lookup;
  // Registered first, so it clears the slot before any awaiting caller resumes.
  lookup.finally(() => {
    if (session.calleeLookup === lookup) session.calleeLookup = null;
  });
  return lookup;
}

function findSessionByCallSid(callSid) {
  if (!callSid) return null;
  for (const session of Object.values(sessions)) {
    if (session.appCallSid === callSid || session.calleeCallSid === callSid || session.streams[callSid]) {
      return session;
    }
  }
  return null;
}

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      console.error('WS send error:', err.message);
    }
  }
}

function notifyApp(session, payload) {
  if (!session?.appWs) return;
  safeSend(session.appWs, payload);
}

function setupHeartbeat(ws) {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
}

const HEARTBEAT_INTERVAL_MS = 20000;
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch {}
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, HEARTBEAT_INTERVAL_MS);

server.on('close', () => {
  clearInterval(heartbeatInterval);
});

// Bounded ring buffer for μ-law 8kHz audio (~8KB/s). Holds up to ~5s of
// frames while Deepgram is connecting initially or reconnecting mid-call.
const DEEPGRAM_BUFFER_MAX_BYTES = 5 * 8000;
const DEEPGRAM_RECONNECT_STEPS = [1, 2, 5, 10, 15, 30];

function getDeepgramReconnectDelayMs(attempt) {
  // DEEPGRAM_RECONNECT_BASE_MS overrides the 1s base unit (test harness only).
  const baseOverride = Number(process.env.DEEPGRAM_RECONNECT_BASE_MS);
  const baseMs = Number.isFinite(baseOverride) && baseOverride > 0 ? baseOverride : 1000;
  const step = DEEPGRAM_RECONNECT_STEPS[Math.min(attempt, DEEPGRAM_RECONNECT_STEPS.length - 1)];
  return step * baseMs;
}

function createAudioRingBuffer(maxBytes = DEEPGRAM_BUFFER_MAX_BYTES) {
  let frames = [];
  let totalBytes = 0;

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      if (chunk.length >= maxBytes) {
        frames = [chunk.subarray(chunk.length - maxBytes)];
        totalBytes = maxBytes;
        return;
      }
      frames.push(chunk);
      totalBytes += chunk.length;
      while (totalBytes > maxBytes && frames.length > 0) {
        const dropped = frames.shift();
        totalBytes -= dropped.length;
      }
    },
    drain() {
      const out = frames;
      frames = [];
      totalBytes = 0;
      return out;
    },
    clear() {
      frames = [];
      totalBytes = 0;
    },
    bytes() {
      return totalBytes;
    },
  };
}

const DEEPGRAM_CLOSE_GRACE_MS = 2000;

function closeDeepgram(dg, { graceful = false } = {}) {
  if (!dg) return;
  if (graceful && typeof dg.sendCloseStream === 'function') {
    try {
      dg.sendCloseStream({ type: 'CloseStream' });
      // Allow Deepgram to flush final transcripts and close on its own; force-close if it stalls.
      const forceTimer = setTimeout(() => {
        try {
          if (typeof dg.close === 'function') {
            dg.close();
          } else if (typeof dg.finish === 'function') {
            dg.finish();
          }
        } catch {}
      }, DEEPGRAM_CLOSE_GRACE_MS);
      forceTimer.unref();
      return;
    } catch {}
  }
  try {
    if (typeof dg.close === 'function') {
      dg.close();
    } else if (typeof dg.finish === 'function') {
      dg.finish();
    }
  } catch {}
}

async function createDeepgramConnection({ sessionId, role, callSid, onDisconnect }) {
  const dg = await deepgram.listen.v1.createConnection({
    model: 'nova-2-phonecall',
    language: 'en-US',
    encoding: 'mulaw',
    sample_rate: 8000,
    channels: 1,
    smart_format: true,
    interim_results: true,
    endpointing: 1500,
    utterances: true,
    reconnectAttempts: 0,
  });

  // Work around @deepgram/sdk ReconnectingWebSocket._disconnect removing all
  // listeners before calling ws.close() on a CONNECTING socket, which emits an
  // unhandled 'error' event in `ws` and crashes Node on handshake timeout.
  if (dg?.socket && typeof dg.socket._disconnect === 'function') {
    const origDisconnect = dg.socket._disconnect.bind(dg.socket);
    dg.socket._disconnect = (...args) => {
      const rawWs = dg.socket._ws;
      if (rawWs && typeof rawWs.on === 'function') {
        rawWs.on('error', () => {});
      }
      return origDisconnect(...args);
    };
  }

  let opened = false;
  let disconnected = false;
  let rejectPendingOpen = null;

  const notifyDisconnect = () => {
    if (disconnected) return;
    disconnected = true;
    if (typeof onDisconnect === 'function') onDisconnect(dg);
  };

  dg.on('message', (data) => {
    try {
      if (data.type !== 'Results') return;
      const alt = data.channel?.alternatives?.[0];
      const transcript = alt?.transcript;
      if (!transcript) return;

      const session = sessions[sessionId];
      if (!session) return;

      notifyApp(session, {
        type: 'transcription',
        role,
        callSid,
        isFinal: !!data.is_final,
        transcript,
        confidence: alt.confidence ?? 0,
        ts: nowIso(),
      });
    } catch (err) {
      console.error('Deepgram message handling error:', err.message);
    }
  });

  dg.on('error', (err) => {
    console.error(`Deepgram error [${sessionId}/${role}/${callSid}]`, err);
    if (opened) {
      notifyDisconnect();
    } else if (rejectPendingOpen) {
      rejectPendingOpen(err instanceof Error ? err : new Error(String(err)));
    }
  });

  dg.on('close', () => {
    console.log(`Deepgram closed [${sessionId}/${role}/${callSid}]`);
    if (opened) {
      notifyDisconnect();
    } else if (rejectPendingOpen) {
      rejectPendingOpen(new Error('Deepgram closed before open'));
    }
  });

  dg.connect();
  await new Promise((resolve, reject) => {
    rejectPendingOpen = reject;
    dg.waitForOpen().then(resolve, reject);
  });
  rejectPendingOpen = null;
  opened = true;
  return dg;
}

function cleanupSessionIfEmpty(sessionId) {
  const session = sessions[sessionId];
  if (!session) return;

  const hasAppWs = !!session.appWs && session.appWs.readyState === WebSocket.OPEN;
  const hasAppCall = !!session.appCallSid;
  const hasCalleeCall = !!session.calleeCallSid;
  const hasStreams = Object.keys(session.streams || {}).length > 0;
  // Kept while /start-session waits on calls.create, so a conference-end in that window
  // finds the session and marks it ended (the dial is then canceled).
  const dialPending = !!session.dialPending;

  if (!hasAppWs && !hasAppCall && !hasCalleeCall && !hasStreams && !dialPending) {
    delete sessions[sessionId];
    console.log(`Deleted empty session ${sessionId}`);
  }
}

// Safety net for sessions whose teardown events never arrived (app crashed,
// callbacks lost). Sessions with no open sockets are dropped after 30 minutes
// of inactivity; anything idle for 6 hours is dropped regardless.
const SESSION_IDLE_MS = 30 * 60 * 1000;
const SESSION_MAX_IDLE_MS = 6 * 60 * 60 * 1000;

function sweepIdleSessions(now = Date.now()) {
  for (const [sessionId, session] of Object.entries(sessions)) {
    const idleMs = now - (session.lastActivityAt || 0);
    const hasOpenSockets =
      (session.appWs && session.appWs.readyState === WebSocket.OPEN) ||
      Object.keys(session.streams || {}).length > 0;
    if (idleMs > SESSION_MAX_IDLE_MS || (!hasOpenSockets && idleMs > SESSION_IDLE_MS)) {
      for (const stream of Object.values(session.streams || {})) {
        try { stream.teardown?.(); } catch {}
      }
      delete sessions[sessionId];
      console.log(`Swept idle session ${sessionId}`);
    }
  }
}

setInterval(sweepIdleSessions, 5 * 60 * 1000).unref();

function scheduleTtsFileDelete(filePath, delayMs = 10 * 60 * 1000) {
  setTimeout(() => {
    fs.unlink(filePath, (err) => {
      if (err && err.code !== 'ENOENT') {
        console.error('Failed to delete temp TTS file:', err.message);
      }
    });
  }, delayMs);
}

// -------------------- WebSocket --------------------

wss.on('connection', (ws, req) => {
  setupHeartbeat(ws);

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    ws.close(1008);
    return;
  }
  const pathname = url.pathname || '/';

  // App WebSocket: ws://host/app?sessionId=...
  if (pathname === '/app') {
    if (!isAuthorizedClient(req.headers)) {
      ws.close(1008, 'Unauthorized');
      return;
    }
    const sessionIdFromQuery = url.searchParams.get('sessionId') || null;
    if (sessionIdFromQuery) {
      const session = getOrCreateSession(sessionIdFromQuery);
      session.appWs = ws;
      notifyApp(session, { type: 'server', event: 'app-ws-connected', sessionId: session.sessionId });
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'register' && msg.sessionId) {
        const session = getOrCreateSession(msg.sessionId);
        session.appWs = ws;
        const sendRegistered = () => notifyApp(session, {
          type: 'server',
          event: 'registered',
          sessionId: session.sessionId,
          roomName: session.roomName,
          appCallSid: session.appCallSid,
          calleeCallSid: session.calleeCallSid,
          conferenceSid: session.conferenceSid,
          // Lets a reconnecting app recover state it missed while offline.
          calleeJoined: session.calleeJoined,
        });
        sendRegistered();
        if (Object.values(session.streams || {}).some((s) => s.captionsPaused)) {
          notifyApp(session, { type: 'captions-status', status: 'paused' });
        }

        // The join webhook may be late or lost; confirm with Twilio and, if
        // the dispatcher is there, tell this socket (if it's still the app's).
        if (!session.calleeJoined && session.conferenceSid && session.calleeCallSid) {
          isCalleeInConference(session)
            .then((joined) => {
              if (joined && sessions[session.sessionId] === session && session.appWs === ws) {
                sendRegistered();
              }
            })
            .catch((err) => console.error('register lookup error:', err.message));
        }
      }
    });

    ws.on('close', () => {
      for (const session of Object.values(sessions)) {
        if (session.appWs === ws) {
          session.appWs = null;
          cleanupSessionIfEmpty(session.sessionId);
          break;
        }
      }
    });

    ws.on('error', (err) => {
      console.error('App WS error:', err.message);
    });

    return;
  }

  // Twilio media stream: wss://host/media-stream
  if (pathname === '/media-stream') {
    let streamSid = null;
    let callSid = null;
    let sessionId = null;
    let role = null;
    let deepgramLive = null;
    let deepgramReady = false;
    let connecting = false;
    let started = false;
    let streamClosed = false;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let captionsPaused = false;
    const audioBuffer = createAudioRingBuffer();

    openMediaStreams++;
    // A stream that never sends a valid start is not Twilio's: drop it.
    const startTimer = setTimeout(() => {
      if (!started) ws.close(1008, 'No valid start');
    }, MEDIA_STREAM_START_TIMEOUT_MS);
    startTimer.unref();

    function isStreamActive() {
      if (streamClosed || ws.readyState !== WebSocket.OPEN) return false;
      if (!sessionId || !callSid) return false;
      const session = sessions[sessionId];
      if (!session || session.conferenceEnded) return false;
      return session.streams?.[callSid]?.ws === ws;
    }

    function setCaptionsPaused(paused) {
      if (captionsPaused === paused) return;
      captionsPaused = paused;
      const session = sessionId ? sessions[sessionId] : null;
      const streamEntry = session?.streams?.[callSid];
      if (streamEntry) streamEntry.captionsPaused = paused;
      if (session) {
        notifyApp(session, { type: 'captions-status', status: paused ? 'paused' : 'active' });
      }
    }

    function teardownStream() {
      if (streamClosed) return;
      streamClosed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      audioBuffer.clear();
      const dg = deepgramLive;
      const wasReady = deepgramReady;
      deepgramLive = null;
      deepgramReady = false;
      closeDeepgram(dg, { graceful: wasReady });
      if (sessionId && callSid && sessions[sessionId]?.streams?.[callSid]?.ws === ws) {
        delete sessions[sessionId].streams[callSid];
        cleanupSessionIfEmpty(sessionId);
      }
    }

    function scheduleReconnect() {
      if (reconnectTimer || connecting || !isStreamActive()) return;
      const delayMs = getDeepgramReconnectDelayMs(reconnectAttempt);
      reconnectAttempt++;
      console.log(`Scheduling Deepgram reconnect [${sessionId}/${role}/${callSid}] in ${delayMs}ms (attempt ${reconnectAttempt})`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!isStreamActive()) {
          audioBuffer.clear();
          return;
        }
        void connectDeepgram();
      }, delayMs);
      reconnectTimer.unref();
    }

    function handleDeepgramDisconnect(dg) {
      if (!dg || dg !== deepgramLive) return;
      deepgramLive = null;
      deepgramReady = false;
      const streamEntry = sessionId && callSid ? sessions[sessionId]?.streams?.[callSid] : null;
      if (streamEntry) streamEntry.deepgramLive = null;
      closeDeepgram(dg);

      if (!isStreamActive()) {
        audioBuffer.clear();
        return;
      }
      setCaptionsPaused(true);
      scheduleReconnect();
    }

    async function connectDeepgram() {
      if (connecting || !isStreamActive()) return;
      if (!sessionId || !role || !callSid) return;

      // Safety guard: only transcribe the remote callee leg
      if (role !== 'callee') return;

      connecting = true;
      let dg = null;
      try {
        dg = await createDeepgramConnection({
          sessionId,
          role,
          callSid,
          onDisconnect: (closedDg) => handleDeepgramDisconnect(closedDg),
        });
      } catch (err) {
        connecting = false;
        console.error(`Deepgram connect error [${sessionId}/${role}/${callSid}]:`, err?.message || err);
        if (!isStreamActive()) {
          audioBuffer.clear();
          return;
        }
        setCaptionsPaused(true);
        scheduleReconnect();
        return;
      }

      connecting = false;
      if (!isStreamActive()) {
        closeDeepgram(dg);
        audioBuffer.clear();
        return;
      }

      deepgramLive = dg;
      deepgramReady = true;
      reconnectAttempt = 0;
      const streamEntry = sessions[sessionId]?.streams?.[callSid];
      if (streamEntry) streamEntry.deepgramLive = dg;

      const buffered = audioBuffer.drain();
      for (let i = 0; i < buffered.length; i++) {
        try {
          dg.sendMedia(buffered[i]);
        } catch (err) {
          console.error('Deepgram flush sendMedia error:', err.message);
          for (let j = i; j < buffered.length; j++) audioBuffer.push(buffered[j]);
          handleDeepgramDisconnect(dg);
          return;
        }
      }

      setCaptionsPaused(false);
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (msg.event) {
        case 'start': {
            if (started) return;
            const params = msg.start?.customParameters || {};
            const startCallSid = msg.start?.callSid || null;
            const startSessionId = typeof params.sessionId === 'string' ? params.sessionId : null;
            const candidate = startSessionId ? sessions[startSessionId] : null;

            // Only the stream /twiml/callee-join asked Twilio to open: an existing session
            // with that leg dialed, its per-session token, and the dialed leg's CallSid.
            const authorized =
              !!candidate &&
              !!startCallSid &&
              params.role === 'callee' &&
              !!candidate.streamToken &&
              safeEqual(params.token, candidate.streamToken) &&
              (candidate.dialPending || !!candidate.calleeCallSid) &&
              (!candidate.calleeCallSid || candidate.calleeCallSid === startCallSid);
            if (!authorized) {
              console.warn('Rejected unauthenticated media stream start');
              ws.close(1008, 'Unauthorized');
              return;
            }

            started = true;
            clearTimeout(startTimer);
            streamSid = msg.start?.streamSid || null;
            callSid = startCallSid;
            sessionId = startSessionId;
            role = 'callee';

            const session = candidate;
            session.lastActivityAt = Date.now();
            session.streams[callSid] = {
              ws,
              streamSid,
              role,
              deepgramLive: null,
              captionsPaused: false,
              teardown: teardownStream,
            };
            session.calleeCallSid = callSid;

            notifyApp(session, {
              type: 'server',
              event: 'stream-started',
              sessionId,
              role,
              callSid,
              streamSid,
            });

            void connectDeepgram();
            break;
          }

        case 'media': {
          // Only media from the callee leg should ever be transcribed
          if (role !== 'callee' || streamClosed) return;
          const payload = msg.media?.payload;
          if (!payload) return;

          const buffer = Buffer.from(payload, 'base64');
          if (deepgramReady && deepgramLive && typeof deepgramLive.sendMedia === 'function') {
            try {
              deepgramLive.sendMedia(buffer);
            } catch (err) {
              console.error('Deepgram sendMedia error:', err.message);
              audioBuffer.push(buffer);
              handleDeepgramDisconnect(deepgramLive);
            }
          } else {
            audioBuffer.push(buffer);
          }
          break;
        }

        case 'stop': {
          teardownStream();
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      openMediaStreams--;
      clearTimeout(startTimer);
      teardownStream();
    });

    ws.on('error', (err) => {
      console.error('Twilio media WS error:', err.message);
      teardownStream();
    });

    return;
  }

  ws.close();
});

// -------------------- Twilio Voice SDK token --------------------

app.get('/token', requireClientAuth, tokenLimiter, (req, res) => {
  try {
    const identity = `user_${crypto.randomUUID()}`;
    const AccessToken = twilio.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;

    const token = new AccessToken(
      ACCOUNT_SID,
      TWILIO_API_KEY,
      TWILIO_API_SECRET,
      { identity, ttl: 3600 }
    );

    token.addGrant(new VoiceGrant({
      outgoingApplicationSid: TWIML_APP_SID,
      incomingAllow: false,
    }));

    res.json({
      identity,
      token: token.toJwt(),
    });
  } catch (err) {
    console.error('Token error:', err);
    res.status(500).json({ error: err.message });
  }
});

// -------------------- App Attest endpoints --------------------

const requireAppKeyOnly = (req, res, next) =>
  safeEqual(req.headers['x-app-key'], APP_API_KEY)
    ? next()
    : res.status(401).json({ error: 'Unauthorized' });

if (APP_ATTEST_ENABLED) {
  app.get('/attest/challenge', requireAppKeyOnly, attestLimiter, (req, res) => {
    const challenge = crypto.randomBytes(32).toString('base64url');
    attestChallenges.set(challenge, Date.now() + ATTEST_CHALLENGE_TTL_MS);
    res.json({ challenge });
  });

  app.post('/attest/register', requireAppKeyOnly, attestLimiter, (req, res) => {
    const { keyId, attestation, challenge } = req.body || {};
    if (!keyId || !attestation || !challenge || !consumeAttestChallenge(challenge)) {
      return res.status(400).json({ error: 'Invalid or expired challenge' });
    }
    try {
      const { publicKey, environment } = verifyAttestation({
        attestation: Buffer.from(attestation, 'base64'),
        challenge,
        keyId,
        bundleIdentifier: APP_BUNDLE_ID,
        teamIdentifier: APPLE_TEAM_ID,
        allowDevelopmentEnvironment: APP_ATTEST_ALLOW_DEVELOPMENT,
      });
      attestKeys.set(keyId, { publicKey, signCount: 0, environment });
      saveAttestKeys();
      res.sendStatus(204);
    } catch (err) {
      console.warn('App Attest attestation rejected:', err.message);
      res.status(401).json({ error: 'Attestation failed' });
    }
  });

  app.post('/attest/session', requireAppKeyOnly, attestLimiter, (req, res) => {
    const { keyId, assertion, challenge } = req.body || {};
    const stored = getUsableAttestKey(keyId);
    if (!stored) {
      return res.status(404).json({ error: 'Unknown key' });
    }
    if (!assertion || !challenge || !consumeAttestChallenge(challenge)) {
      return res.status(400).json({ error: 'Invalid or expired challenge' });
    }
    try {
      const { signCount } = verifyAssertion({
        assertion: Buffer.from(assertion, 'base64'),
        payload: challenge,
        publicKey: stored.publicKey,
        bundleIdentifier: APP_BUNDLE_ID,
        teamIdentifier: APPLE_TEAM_ID,
        signCount: stored.signCount,
      });
      stored.signCount = signCount;
      saveAttestKeys();
      res.json({
        token: signAttestSessionToken(keyId),
        expiresIn: Math.floor(ATTEST_SESSION_TTL_MS / 1000),
      });
    } catch (err) {
      console.warn('App Attest assertion rejected:', err.message);
      res.status(401).json({ error: 'Assertion failed' });
    }
  });
}

// -------------------- Session bootstrap --------------------

app.post('/start-session', requireClientAuth, dialLimiter, async (req, res) => {
    const { sessionId, to } = req.body;
    if (!sessionId || !to) {
      return res.status(400).json({ error: 'sessionId and to are required' });
    }
    if (!isAllowedDialTarget(to)) {
      return res.status(403).json({ error: 'Destination number not allowed' });
    }
  
    try {
      const session = getOrCreateSession(sessionId);
  
      const calleeJoinUrl =
        `${PUBLIC_BASE_URL}/twiml/callee-join?sessionId=${encodeURIComponent(sessionId)}`;
  
      // One dispatcher leg per call: a duplicate request would ring them twice, and the
      // first leg would never be canceled.
      if (session.dialPending || session.calleeCallSid) {
        return res.status(409).json({ error: 'Already dialing' });
      }
      let calleeCall;
      session.dialPending = true;
      try {
        calleeCall = await client.calls.create({
          to,
          from: TWILIO_PHONE_NUMBER,
          url: calleeJoinUrl,
          statusCallback: `${PUBLIC_BASE_URL}/call-status`,
          statusCallbackMethod: 'POST',
          statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        });
      } finally {
        session.dialPending = false;
      }
  
      // The app's leg can drop while the dial is in flight: its conference-end then found
      // no leg to cancel. The callee is only dialed once the app's conference exists, so an
      // end before this point means the app is gone. (conference-end sets the flag before
      // it frees the session, so this object still carries it.)
      if (session.conferenceEnded || sessions[sessionId]?.conferenceEnded) {
        cancelCalleeLeg(calleeCall.sid);
        cleanupSessionIfEmpty(sessionId); // was only kept for the dial
        return res.status(409).json({ error: 'Call already ended' });
      }
      // Freed for another reason (the app's WebSocket closed before its leg's join
      // webhook), the call is still live: write to the session as it is now, which a late
      // join or a re-register may already have recreated, or put this one back.
      const live = sessions[sessionId] || (sessions[sessionId] = session);

      live.calleeCallSid = calleeCall.sid;
      live.callerNumber = req.body.callerNumber || null;
      live.callerLocation = cleanLocation(req.body.location);

      res.json({
        ok: true,
        sessionId,
        roomName: session.roomName,
        calleeCallSid: calleeCall.sid,
      });
    } catch (err) {
      console.error('start-session error:', err);
      cleanupSessionIfEmpty(sessionId); // a failed dial no longer holds the session
      res.status(500).json({ error: err.message });
    }
  });

// -------------------- TwiML endpoints --------------------

// Twilio accepts only these values ('announcement' delivers both
// 'announcement-end' and 'announcement-fail'). Both legs send the same list:
// only the first participant's statusCallback settings take effect.
const CONFERENCE_STATUS_EVENTS = 'start end join leave mute hold modify speaker announcement';

// App joins the conference as a live participant.
// No media stream here, so the app user's own voice is not transcribed.
app.post('/twiml/app-join', requireTwilioSignature, (req, res) => {
  
    const sessionId = req.body.sessionId || req.query.sessionId;
  
    if (!sessionId) {
      return res.type('text/xml').send('<Response><Say>Missing session ID.</Say></Response>');
    }
  
    const session = getOrCreateSession(sessionId);
    const VoiceResponse = twilio.twiml.VoiceResponse;
    const twiml = new VoiceResponse();
  
    const dial = twiml.dial();
    dial.conference(
      {
        participantLabel: session.appParticipantLabel,
        startConferenceOnEnter: true,
        endConferenceOnExit: true,
        beep: false,
        waitUrl: '',
        statusCallback: `${PUBLIC_BASE_URL}/conference-events`,
        statusCallbackMethod: 'POST',
        statusCallbackEvent: CONFERENCE_STATUS_EVENTS,
      },
      session.roomName
    );
  
    res.type('text/xml').send(twiml.toString());
  });
// Callee joins the conference and ONLY this leg is streamed for transcription.
app.post('/twiml/callee-join', requireTwilioSignature, (req, res) => {
  const sessionId = req.body.sessionId || req.query.sessionId;
  if (!sessionId) {
    return res.type('text/xml').send('<Response><Say>Missing session ID.</Say></Response>');
  }
  // The app's conference is over: don't start a new one with the dispatcher alone in it.
  if (sessions[sessionId]?.conferenceEnded) {
    return res.type('text/xml').send('<Response><Hangup/></Response>');
  }

  const session = getOrCreateSession(sessionId);
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const twiml = new VoiceResponse();

  const start = twiml.start();
  const stream = start.stream({
    url: `wss://${new URL(PUBLIC_BASE_URL).host}/media-stream`,
    name: `callee-${sessionId}`,
    track: 'inbound_track',
  });
  stream.parameter({ name: 'sessionId', value: sessionId });
  stream.parameter({ name: 'role', value: 'callee' });
  // /media-stream only accepts a start carrying this; it reaches Twilio in signed-webhook TwiML.
  if (!session.streamToken) session.streamToken = crypto.randomBytes(32).toString('base64url');
  stream.parameter({ name: 'token', value: session.streamToken });

  const dial = twiml.dial();
  dial.conference(
    {
      participantLabel: session.calleeParticipantLabel,
      startConferenceOnEnter: true,
      // If the dispatcher hangs up, end the conference so the app leg drops too.
      endConferenceOnExit: true,
      beep: false,
      statusCallback: `${PUBLIC_BASE_URL}/conference-events`,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: CONFERENCE_STATUS_EVENTS,
    },
    session.roomName
  );
  res.type('text/xml').send(twiml.toString());
});

// -------------------- TTS queue --------------------
/*
 * Each queue item: { announceUrl, playMs, targetCallSids, text, target, endCallAfter? }
 * Audio is generated eagerly (before enqueue) so there's no delay when dequeued.
 * drainTtsQueue fires the next item only when the previous announcement finishes
 * (Twilio sends 'announcement-end', or 'announcement-fail', for each target leg).
 */

// `caller` is the item whose enqueueTts() is awaiting this call: that caller
// reports its own failure, so only other items are reported from here.
async function drainTtsQueue(session, { caller = null } = {}) {
  if (session.announcementPlaying || session.ttsQueue.length === 0) return null;
  if (!session.conferenceSid) return null;

  const item = session.ttsQueue.shift();
  session.announcementPlaying = true;
  session.currentlyPlayingItem = item;
  // Twilio sends one announcement-end/-fail per target leg, with no ID for the
  // announcement: track which legs are still playing and when this item started.
  item.startedAt = Date.now();
  item.pendingCallSids = new Set(item.targetCallSids);
  item.failedCallSids = [];
  // Legs where an earlier item, given up on by the fallback timer, may still be
  // playing: starting this item cuts it off, and its late end must not count here.
  item.staleLegs = new Set(item.targetCallSids.filter((sid) => session.abandonedLegs.has(sid)));
  for (const sid of item.targetCallSids) session.abandonedLegs.delete(sid);
  item.legStartedAt = {}; // CallSid -> when Twilio accepted this item for that leg
  item.swallowedFail = false;

  notifyApp(session, {
    type: 'speaking',
    state: 'start',
    sessionId: session.sessionId,
    target: item.target || 'callee',
    text: item.text || '',
    ts: nowIso(),
  });

  // Fallback: if the 'announcement-end'/'-fail' events never arrive, unblock anyway.
  const wordCount = (item.text || '').split(/\s+/).length;
  // Never before the audio could have finished. TTS_FALLBACK_MS overrides it (test harness only).
  const fallbackOverride = Number(process.env.TTS_FALLBACK_MS);
  const fallbackMs = fallbackOverride > 0
    ? fallbackOverride
    : Math.max(45000, (item.playMs || 0) + 15000, wordCount * 150 + 7000);
  const fallbackTimer = setTimeout(() => {
    if (session.announcementPlaying && session.currentlyPlayingItem === item) {
      console.warn(`[TTS] Session ${session.sessionId}: announcement end/fail never arrived after ${fallbackMs}ms — unblocking queue`);
      session.announcementPlaying = false;
      session.currentlyPlayingItem = null;
      for (const sid of item.pendingCallSids) session.abandonedLegs.add(sid);
      const failed = item.failedCallSids.length > 0 || item.swallowedFail;
      if (failed) {
        notifyApp(session, {
          type: 'speaking', state: 'error', sessionId: session.sessionId,
          target: item.target || 'callee', text: item.text || '', reason: 'announcement-failed', ts: nowIso(),
        });
      }
      if (item.endCallAfter) {
        notifyApp(session, { type: 'call-ending', sessionId: session.sessionId, ts: nowIso(), reason: failed ? 'tts-failed' : 'fallback-timeout' });
      } else if (session.ttsQueue.length > 0) {
        drainTtsQueue(session).catch(e => console.error('drainTtsQueue fallback retry:', e.message));
      } else {
        notifyApp(session, { type: 'speaking', state: 'stop', sessionId: session.sessionId, ts: nowIso() });
      }
    }
  }, fallbackMs);

  try {
    for (const callSid of item.targetCallSids) {
      await client
        .conferences(session.conferenceSid)
        .participants(callSid)
        .update({ announceUrl: item.announceUrl, announceMethod: 'GET' });
      item.legStartedAt[callSid] = Date.now();
    }
    console.log(`[TTS] Playing for session ${session.sessionId} (fallback in ${fallbackMs}ms)`);
  } catch (err) {
    clearTimeout(fallbackTimer);
    console.error('drainTtsQueue announce error:', err.message);
    session.announcementPlaying = false;
    session.currentlyPlayingItem = null;
    // Audio may still be playing on these legs (an abandoned earlier item, or this
    // item where Twilio accepted it): keep the next item from taking its end.
    for (const sid of [...item.staleLegs, ...Object.keys(item.legStartedAt)]) session.abandonedLegs.add(sid);
    if (item !== caller) {
      // A queued item: its request already got 200, so tell the app it was dropped.
      notifyApp(session, {
        type: 'speaking', state: 'error', sessionId: session.sessionId,
        target: item.target || 'callee', text: item.text || '', reason: 'announcement-failed', ts: nowIso(),
      });
      if (item.endCallAfter) {
        notifyApp(session, { type: 'call-ending', sessionId: session.sessionId, ts: nowIso(), reason: 'tts-failed' });
        return { item, error: err };
      }
    }
    // Skip failed item and try the next one. For the caller's own item, only after the
    // caller has reported it: the app takes the next 'start' to mean this one played.
    const next = () => drainTtsQueue(session).catch(e => console.error('drainTtsQueue retry error:', e.message));
    if (item === caller) setImmediate(next); else next();
    return { item, error: err };
  }
  return { item };
}

// Queues an item and starts playback if idle. Throws if this item was played
// straight away and Twilio rejected it, so callers can report the failure.
async function enqueueTts(session, item) {
  session.ttsQueue.push(item);
  console.log(`TTS enqueued for session ${session.sessionId} (queue depth: ${session.ttsQueue.length}, playing: ${session.announcementPlaying})`);
  const result = await drainTtsQueue(session, { caller: item });
  if (result?.item === item && result.error) throw result.error;
}

const CLEAR_SPEECH_SETTINGS = { stability: 0.75, similarity_boost: 0.75, speed: 0.9 };
const DIRECTIONALS = { N: 'north', S: 'south', E: 'east', W: 'west' };

// Conservative pre-TTS normalization so ElevenLabs speaks addresses, callback
// numbers, and coordinates clearly. Leaves "St."/"St" alone (ambiguous with
// "Saint") so ElevenLabs handles it in context.
function normalizeForSpeech(text) {
  if (typeof text !== 'string' || !text) return text;

  let out = text;

  // Leading minus before numbers (safety net for coordinates like -122.4194).
  out = out.replace(/(^|[\s,(])-(\d)/g, '$1negative $2');

  // Phone-number-like digit sequences (7+ digits, including hyphenated,
  // parenthesized, dotted NANP, or E.164 formats) -> spaced digits.
  // Uses horizontal whitespace only (never crosses newlines) and requires an
  // explicit "+" or "1-" country-code prefix so preceding numbers (e.g. "Floor 2")
  // aren't merged into the phone number. Excludes decimals and alphanumeric tokens.
  out = out.replace(
    /(?<![\w-]|\d\.)(?:(?:\+\d{1,3}[ \t-]?|1-?)?(?:\(\d{3}\)[ \t-]?|\d{3}[ \t-])\d{3}[ \t-]?\d{4}|(?:\+?\d{1,3}\.)?\d{3}\.\d{3}\.\d{4}|\d{3}-\d{4}|\+?\d{7,15})(?![\w-]|\.\d)/g,
    (match) => match.replace(/\D/g, '').split('').join(' ')
  );

  // Pre-directional after a street number: "123 N. Main" -> "123 north Main".
  // Excludes lettered street names like "123 E St NW" (immediately followed by a street suffix).
  out = out.replace(
    /(\b\d+[ \t]+)([NSEW])\.?(?=[ \t]+(?!(?:St\.?|Street|Ave\.?|Avenue|Blvd\.?|Boulevard|Rd\.?|Road|Ln\.?|Lane|Ct\.?|Court|Dr\.?|Drive|Pl\.?|Place|Way|Pkwy\.?|Parkway)\b)[A-Za-z0-9])/g,
    (_, prefix, dir) => `${prefix}${DIRECTIONALS[dir]}`
  );

  // Unit abbreviation before a number, #unit, or single-letter unit: "Apt. 4B" -> "Apartment 4B".
  out = out.replace(/\bApt\.?(?=\s+(?:#?\d|[A-Z]\b))/gi, 'Apartment');

  // Unambiguous US street suffixes. Consumes a trailing period before a comma or
  // another period, while preserving a sentence-ending period.
  const suffixMap = [
    [/\bAve(?:\.(?=\s*,|\.))?(?=\s|[.,]|$)/gi, 'Avenue'],
    [/\bBlvd(?:\.(?=\s*,|\.))?(?=\s|[.,]|$)/gi, 'Boulevard'],
    [/\bRd(?:\.(?=\s*,|\.))?(?=\s|[.,]|$)/gi, 'Road'],
    [/\bLn(?:\.(?=\s*,|\.))?(?=\s|[.,]|$)/gi, 'Lane'],
  ];
  for (const [pattern, replacement] of suffixMap) {
    out = out.replace(pattern, replacement);
  }

  // "Dr." / "Dr" -> "Drive" and "Ct." / "Ct" -> "Court" only after a street
  // number + street name and followed by a comma, period, digit, or end of
  // string — avoiding titles/names ("Call my Dr.", "2 pills Dr. Smith"),
  // medical terms ("3 ct scans"), and the state abbreviation "CT".
  out = out.replace(
    /(\b\d+[ \t]+(?:[A-Za-z0-9']+[ \t]+){1,4})Dr(?:\.(?=\s*,|\.)|(?=\.(?:[ \t]+\d|\s*$)|\s*,|[ \t]+\d|\s*$))/gi,
    '$1Drive'
  );
  out = out.replace(
    /(\b\d+[ \t]+(?:[A-Za-z0-9']+[ \t]+){1,4})Ct(?:\.(?=\s*,|\.)|(?=\.(?:[ \t]+\d|\s*$)|\s*,|[ \t]+\d|\s*$))/g,
    '$1Court'
  );

  // Post-directional after a street suffix: "123 Oak Drive W." -> "123 Oak Drive west."
  out = out.replace(
    /(\b(?:Street|St\.?|Avenue|Boulevard|Drive|Road|Lane|Court|Way|Place|Pl\.?|Parkway|Pkwy\.?)[ \t]+)([NSEW])(?:\.(?=\s*,|\.))?(?=\s*,|\s*\.|[ \t]+[A-Z]|$)/g,
    (_, prefix, dir) => `${prefix}${DIRECTIONALS[dir]}`
  );

  return out;
}

async function synthesizeToAnnounceUrl(text, voiceId, voiceSettings = null) {
  const normalizedText = normalizeForSpeech(text);
  const payload = { text: normalizedText, model_id: 'eleven_multilingual_v2' };
  if (voiceSettings && Object.keys(voiceSettings).length > 0) {
    payload.voice_settings = voiceSettings;
  }

  const elevenRes = await fetch(
    // mp3_44100_128 is the default; it's explicit because playMs below assumes 128 kbit/s.
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!elevenRes.ok) {
    throw new Error(`ElevenLabs error ${elevenRes.status}: ${await elevenRes.text()}`);
  }

  const audioBuffer = Buffer.from(await elevenRes.arrayBuffer());
  if (!audioBuffer.length) throw new Error('ElevenLabs returned empty audio');

  const fileName = `${crypto.randomUUID()}.mp3`;
  const filePath = path.join(ttsDir, fileName);
  fs.writeFileSync(filePath, audioBuffer);
  scheduleTtsFileDelete(filePath);

  return {
    announceUrl: `${PUBLIC_BASE_URL}/tts-twiml/${encodeURIComponent(fileName)}`,
    // How long Twilio takes to play it: the TwiML's pause (counted as 1 s, in case
    // Twilio rounds 1.5 down) plus the audio (128 kbit/s mp3 = 16 bytes per ms).
    playMs: 1000 + Math.round(audioBuffer.length / 16),
  };
}

// -------------------- Intro message --------------------

async function playIntroMessage(session) {
  if (!session.conferenceSid || !session.calleeCallSid) return;

  const parts = [
    'This call is from a hearing-impaired person using the SOSolutions app.',
  ];
  if (session.callerLocation) {
    parts.push(`They are located at ${session.callerLocation}.`);
  }
  parts.push('Please do not hang up.');

  const text = parts.join(' ');

  try {
    const { announceUrl, playMs } = await synthesizeToAnnounceUrl(
      text,
      ELEVENLABS_VOICE_ID,
      CLEAR_SPEECH_SETTINGS
    );

    await enqueueTts(session, {
      announceUrl,
      playMs,
      targetCallSids: [session.calleeCallSid],
      text,
      target: 'callee',
    });
  } catch (err) {
    // Synthesis failed, or Twilio rejected it as it started. No request is waiting on
    // the intro, so tell the app: it carries the caller's location, which the app then
    // sends as a reply. (Same shape as a reply Twilio couldn't play.)
    notifyApp(session, {
      type: 'speaking', state: 'error', sessionId: session.sessionId,
      target: 'callee', text, reason: 'announcement-failed', ts: nowIso(),
    });
    throw err;
  }

  console.log(`Intro message enqueued for session ${session.sessionId}`);
}

// -------------------- Status callbacks --------------------

app.post('/conference-events', requireTwilioSignature, (req, res) => {
  const {
    ConferenceSid,
    FriendlyName,
    CallSid,
    StatusCallbackEvent,
    ParticipantLabel,
  } = req.body;

  const roomName = FriendlyName || '';
  const sessionId = roomName.startsWith('room_') ? roomName.slice(5) : null;

  // Departure/end callbacks can arrive after the session was freed; don't
  // recreate it (or reattach the ended conference) for those.
  const isTeardownEvent =
    StatusCallbackEvent === 'participant-leave' || StatusCallbackEvent === 'conference-end';
  const session = !sessionId ? null
    : isTeardownEvent ? sessions[sessionId] || null
    : getOrCreateSession(sessionId);

  if (session) {
    if (!isTeardownEvent) {
      session.conferenceSid = ConferenceSid || session.conferenceSid;
    }

    if (ParticipantLabel === session.appParticipantLabel) {
      session.appCallSid = CallSid || session.appCallSid;
    }
    if (ParticipantLabel === session.calleeParticipantLabel) {
      session.calleeCallSid = CallSid || session.calleeCallSid;
    }

    // Track legs leaving so the session can be freed once everything is gone.
    if (StatusCallbackEvent === 'participant-join' && ParticipantLabel === session.calleeParticipantLabel) {
      session.calleeJoined = true;
    }
    if (StatusCallbackEvent === 'participant-leave') {
      if (ParticipantLabel === session.appParticipantLabel) session.appCallSid = null;
      if (ParticipantLabel === session.calleeParticipantLabel) {
        session.calleeCallSid = null;
        session.calleeJoined = false;
      }
    }

    if (
      StatusCallbackEvent === 'participant-join' &&
      ParticipantLabel === session.calleeParticipantLabel &&
      !session.introPlayed
    ) {
      session.introPlayed = true;
      playIntroMessage(session).catch(err =>
        console.error('playIntroMessage error:', err.message)
      );
    }

    // Twilio fires 'announcement-end' when audio finishes playing, or
    // 'announcement-fail' when it couldn't play it, once per target leg. When
    // every leg of the playing item has reported, advance the queue, signal
    // end-of-call if this was the goodbye message, or clear the indicator.
    if (StatusCallbackEvent === 'announcement-end' || StatusCallbackEvent === 'announcement-fail') {
      const playing = session.currentlyPlayingItem;
      const eventMs = Date.parse(req.body.Timestamp || '');
      // Twilio redelivers a callback with the same SequenceNumber: drop exact duplicates.
      // SequenceNumber counts per conference, so key it by ConferenceSid.
      const seq = req.body.SequenceNumber ? `${ConferenceSid}:${req.body.SequenceNumber}` : null;
      const duplicate = !!seq && session.announcementSeqs.has(seq);
      if (seq) session.announcementSeqs.add(seq);
      // Ignore events that can't be for the playing item: nothing playing, a leg
      // it isn't waiting on, or generated before it started (a late or duplicate
      // callback for an earlier item; 2 s slack for clock skew).
      // CallSid is only sent while the participant is still in the conference.
      const legSid = CallSid || (playing?.pendingCallSids.size === 1 ? [...playing.pendingCallSids][0] : null);
      let forPlaying = !duplicate && playing &&
        playing.pendingCallSids.has(legSid) &&
        !(eventMs < playing.startedAt - 2000);
      // On a leg where the fallback gave up on an earlier item, the first event that
      // arrives before this item could have finished playing is that earlier item's end
      // (it was cut off when this item started). Only with a CallSid: a guessed leg
      // could be the wrong one. If it was a fail, the fallback still reports it.
      if (forPlaying && CallSid && playing.staleLegs.delete(legSid)) {
        const legStart = playing.legStartedAt[legSid] ?? Date.now(); // update not back yet
        if (Date.now() < legStart + (playing.playMs || 0) - 500) {
          forPlaying = false;
          if (StatusCallbackEvent === 'announcement-fail') playing.swallowedFail = true;
        }
      }
      // An event on a leg nothing is waiting on: an abandoned announcement has ended.
      if (!duplicate && CallSid && !(playing && playing.pendingCallSids.has(CallSid))) {
        session.abandonedLegs.delete(CallSid);
      }
      if (!forPlaying) {
        console.log(`[TTS] Ignoring stale '${StatusCallbackEvent}' for session ${sessionId}`);
      } else {
        playing.pendingCallSids.delete(legSid);
        if (StatusCallbackEvent === 'announcement-fail') playing.failedCallSids.push(legSid);
      }
    }
    if (
      (StatusCallbackEvent === 'announcement-end' || StatusCallbackEvent === 'announcement-fail') &&
      session.currentlyPlayingItem?.pendingCallSids.size === 0
    ) {
      const finished = session.currentlyPlayingItem;
      // A fail swallowed as a stale event may have been this item's own: an end that
      // completes it later can't prove it played, so report it as not delivered
      // (a needless resend beats a reply the dispatcher never heard).
      const failed = finished.failedCallSids.length > 0 || finished.swallowedFail;
      console.log(`[TTS] Announcement ${failed ? 'failed' : 'finished'} for session ${sessionId} — unblocking queue (depth: ${session.ttsQueue.length})`);
      session.currentlyPlayingItem = null;
      session.announcementPlaying = false;

      if (failed) {
        notifyApp(session, {
          type: 'speaking',
          state: 'error',
          sessionId,
          target: finished.target || 'callee',
          text: finished.text || '',
          reason: 'announcement-failed',
          ts: nowIso(),
        });
      }

      if (finished.endCallAfter) {
        console.log(`[TTS] Goodbye message ${failed ? 'failed' : 'finished'} for session ${sessionId} — notifying app to disconnect`);
        notifyApp(session, {
          type: 'call-ending',
          sessionId,
          ts: nowIso(),
          ...(failed ? { reason: 'tts-failed' } : {}),
        });
      } else if (session.ttsQueue.length > 0) {
        drainTtsQueue(session).catch(err =>
          console.error('drainTtsQueue (announcement) error:', err.message)
        );
      } else {
        notifyApp(session, {
          type: 'speaking',
          state: 'stop',
          sessionId,
          ts: nowIso(),
        });
      }
    }

    notifyApp(session, {
      type: 'conference',
      sessionId,
      conferenceSid: session.conferenceSid,
      callSid: CallSid,
      participantLabel: ParticipantLabel,
      event: StatusCallbackEvent,
      ts: nowIso(),
    });
  }

  // Ignore an end from some other conference (a late redelivery, or a stray one).
  const sameConference =
    !ConferenceSid || !session?.conferenceSid || ConferenceSid === session.conferenceSid;
  if (session && StatusCallbackEvent === 'conference-end' && sameConference) {
    session.conferenceEnded = true;
    // The app's leg left (dropped, failed, hung up) while the dispatcher's phone was
    // still ringing. Nothing else cancels that leg, and the app may never reach us again,
    // so stop it here instead of leaving a 911 line ringing with nobody on the call.
    if (session.calleeCallSid && !session.calleeJoined) {
      cancelCalleeLeg(session.calleeCallSid);
    }
    session.appCallSid = null;
    session.calleeJoined = false;
    session.calleeCallSid = null;
    session.conferenceSid = null;
    session.ttsQueue = [];
    cleanupSessionIfEmpty(sessionId);
  }

  console.log(`[conf-event] ${StatusCallbackEvent} | room=${FriendlyName} | label=${ParticipantLabel} | callSid=${CallSid}`);
  res.sendStatus(200);
});

// 'canceled' only works while ringing; if they answered in the meantime, end it.
function cancelCalleeLeg(calleeSid) {
  client.calls(calleeSid).update({ status: 'canceled' })
    .catch(() => client.calls(calleeSid).update({ status: 'completed' }))
    .catch(err => console.error('cancel ringing leg error:', err.message));
}

const FINAL_CALL_STATUSES = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

app.post('/call-status', requireTwilioSignature, (req, res) => {
  const { CallSid, CallStatus } = req.body;
  const session = findSessionByCallSid(CallSid);

  if (session) {
    notifyApp(session, {
      type: 'call-status',
      sessionId: session.sessionId,
      callSid: CallSid,
      status: CallStatus,
      ts: nowIso(),
    });

    if (CallSid === session.appCallSid && CallStatus === 'completed') {
      session.appCallSid = null;
    }
    if (CallSid === session.calleeCallSid && FINAL_CALL_STATUSES.has(CallStatus)) {
      session.calleeCallSid = null;
      // The dispatcher's leg is gone (hung up, busy, no answer...). End the
      // conference so the app leg isn't left connected on its own.
      if (session.conferenceSid) {
        client.conferences(session.conferenceSid)
          .update({ status: 'completed' })
          .catch(err => console.error('end conference error:', err.message));
      }
    }

    cleanupSessionIfEmpty(session.sessionId);
  }

  res.sendStatus(200);
});

// -------------------- Conference participant controls --------------------

app.post('/mute', requireClientAuth, async (req, res) => {
  const { sessionId, target = 'app', muted = true } = req.body;
  const session = sessions[sessionId];
  if (!session?.conferenceSid) {
    return res.status(409).json({ error: 'Conference not ready' });
  }

  const targetCallSid =
    target === 'callee' ? session.calleeCallSid :
    target === 'app' ? session.appCallSid :
    null;

  if (!targetCallSid) {
    return res.status(404).json({ error: `No ${target} participant found` });
  }

  try {
    await client
      .conferences(session.conferenceSid)
      .participants(targetCallSid)
      .update({ muted: !!muted });

    res.json({ ok: true, sessionId, target, muted: !!muted });
  } catch (err) {
    console.error('mute error:', err);
    res.status(500).json({ error: err.message });
  }
});

// -------------------- ElevenLabs TTS via conference announcement --------------------

app.post('/speak', requireClientAuth, async (req, res) => {
  const { sessionId, text, target = 'callee' } = req.body;

  if (!sessionId || !text) {
    return res.status(400).json({ error: 'sessionId and text are required' });
  }

  const session = sessions[sessionId];
  if (!session?.conferenceSid) {
    return res.status(409).json({ error: 'Conference not ready' });
  }
  if (session.ending) {
    return res.status(409).json({ error: 'Call is ending' });
  }
  if ((target === 'callee' || target === 'both') && !(await isCalleeInConference(session))) {
    return res.status(409).json({ error: 'Dispatcher has not answered yet' });
  }

  try {
    const { announceUrl, playMs } = await synthesizeToAnnounceUrl(text, ELEVENLABS_VOICE_ID);
    // The caller may have hung up while the audio was being generated.
    if (session.ending) {
      return res.status(409).json({ error: 'Call is ending' });
    }

    const targetCallSids = [];
    if (target === 'callee' || target === 'both') {
      if (session.calleeCallSid) targetCallSids.push(session.calleeCallSid);
    }
    if (target === 'app' || target === 'both') {
      if (session.appCallSid) targetCallSids.push(session.appCallSid);
    }

    if (!targetCallSids.length) {
      return res.status(404).json({ error: 'No target participant is currently connected' });
    }

    await enqueueTts(session, {
      announceUrl,
      playMs,
      targetCallSids,
      text,
      target,
    });

    res.json({
      ok: true,
      sessionId,
      target,
      targets: targetCallSids,
      announceUrl,
      queued: session.announcementPlaying,
    });
  } catch (err) {
    console.error('speak error:', err);
    notifyApp(session, {
      type: 'speaking',
      state: 'error',
      sessionId,
      target,
      text, // no reason: the HTTP error reports it; the text says which reply stopped
      error: err.message,
      ts: nowIso(),
    });
    res.status(500).json({ error: err.message });
  }
});

// Graceful end-of-call: speak a goodbye message with callback number to the
// dispatcher, then signal the iOS app to disconnect once it has finished.
app.post('/end-call', requireClientAuth, async (req, res) => {
  const { sessionId } = req.body;
  if (!sessionId) {
    return res.status(400).json({ error: 'sessionId required' });
  }

  const session = sessions[sessionId];
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }

  session.ending = true;

  // Dispatcher hasn't answered (still ringing, or already gone): stop the
  // ringing leg so their phone doesn't keep ringing, skip the goodbye, and
  // tell the app to hang up now.
  const calleeInConference = await isCalleeInConference(session, { force: true });
  if (!calleeInConference) {
    if (session.calleeCallSid) cancelCalleeLeg(session.calleeCallSid);
    notifyApp(session, { type: 'call-ending', sessionId, ts: nowIso(), reason: 'not-answered' });
    return res.json({ ok: true, skipped: 'not-answered' });
  }

  // Drop any pending TTS items — the user is leaving, only the goodbye matters.
  // Their requests already got 200: tell the app each one was never played.
  if (session.ttsQueue.length > 0) {
    console.log(`[end-call] Dropping ${session.ttsQueue.length} queued TTS items for session ${sessionId}`);
    const dropped = session.ttsQueue;
    session.ttsQueue = [];
    for (const item of dropped) {
      notifyApp(session, {
        type: 'speaking', state: 'error', sessionId,
        target: item.target || 'callee', text: item.text || '',
        reason: 'announcement-failed', detail: 'dropped-at-hang-up', ts: nowIso(),
      });
    }
  }

  let text = 'The caller is ending the call.';
  if (session.callerNumber) {
    text += ` You can reach them back at ${session.callerNumber}. Again, ${session.callerNumber}.`;
  }

  try {
    const { announceUrl, playMs } = await synthesizeToAnnounceUrl(
      text,
      ELEVENLABS_GOODBYE_VOICE_ID,
      CLEAR_SPEECH_SETTINGS
    );

    await enqueueTts(session, {
      announceUrl,
      playMs,
      targetCallSids: [session.calleeCallSid],
      text,
      target: 'callee',
      endCallAfter: true,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('end-call error:', err.message);
    // If TTS fails, still let the app hang up so the user isn't stuck.
    notifyApp(session, { type: 'call-ending', sessionId, ts: nowIso(), reason: 'tts-failed' });
    res.status(500).json({ error: err.message });
  }
});

app.get('/tts/:file', (req, res) => {
  const fileName = path.basename(req.params.file);
  const filePath = path.join(ttsDir, fileName);

  if (!fs.existsSync(filePath)) {
    return res.sendStatus(404);
  }

  res.type('audio/mpeg');
  res.sendFile(filePath);
});

app.get('/tts-twiml/:file', (req, res) => {
  const fileName = path.basename(req.params.file);
  const url = `${PUBLIC_BASE_URL}/tts/${encodeURIComponent(fileName)}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="1.5"/>
  <Play>${escapeXml(url)}</Play>
</Response>`;
  res.type('text/xml').send(xml);
});

// -------------------- Fireworks passthrough --------------------
/*
 * Proxies chat completions to Fireworks. The client controls reasoning
 * parameters on the request side (so per-model overrides like Qwen3's
 * enable_thinking pass through untouched). The server sanitizes the
 * *response* by removing reasoning_content / thinking traces so the client
 * only ever sees the final answer in `content`.
 *
 * Reference: https://docs.fireworks.ai/getting-started/quickstart
 */

const REASONING_RESPONSE_FIELDS = [
  'reasoning_content',  // Kimi, Qwen3 — chain-of-thought trace
  'reasoning',          // OpenAI o-series style
  'thinking',           // Anthropic-style thinking blocks
];

function stripReasoningFromResponse(data) {
  if (!data || typeof data !== 'object') return data;
  if (!Array.isArray(data.choices)) return data;

  data.choices = data.choices.map((choice) => {
    if (!choice?.message) return choice;
    const msg = { ...choice.message };

    // If `content` is empty/null but reasoning has the actual answer, promote it.
    // (Some Qwen3 configurations dump the answer into reasoning_content when
    // thinking mode silently activates — we'd rather surface that than show
    // the user nothing.)
    const hasUsableContent =
      typeof msg.content === 'string' && msg.content.trim().length > 0;

    if (!hasUsableContent && typeof msg.reasoning_content === 'string') {
      // Try to extract the final answer from the reasoning trace by taking
      // the text after the last newline-separated section break.
      const trace = msg.reasoning_content.trim();
      msg.content = trace;
    }

    // Now drop all reasoning fields regardless
    for (const field of REASONING_RESPONSE_FIELDS) {
      delete msg[field];
    }

    return { ...choice, message: msg };
  });

  return data;
}

app.post('/fireworks/chat', requireClientAuth, fireworksLimiter, async (req, res) => {
  try {
    const response = await axios.post(
      'https://api.fireworks.ai/inference/v1/chat/completions',
      req.body,
      {
        headers: {
          Authorization: `Bearer ${FIREWORKS_API_KEY}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const sanitized = stripReasoningFromResponse(response.data);
    res.json(sanitized);
  } catch (err) {
    console.error('Fireworks error:', err.response?.data || err.message);
    res.status(err.response?.status || 500).json({
      error: err.response?.data?.error || 'Fireworks request failed',
    });
  }
});

// -------------------- Health/debug --------------------

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    sessions: Object.keys(sessions).length,
    time: nowIso(),
  });
});

app.get('/sessions/:sessionId', requireClientAuth, (req, res) => {
  const session = sessions[req.params.sessionId];
  if (!session) return res.status(404).json({ error: 'Not found' });

  res.json({
    sessionId: session.sessionId,
    roomName: session.roomName,
    conferenceSid: session.conferenceSid,
    appCallSid: session.appCallSid,
    calleeCallSid: session.calleeCallSid,
    hasAppWs: !!session.appWs && session.appWs.readyState === WebSocket.OPEN,
    streams: Object.fromEntries(
      Object.entries(session.streams).map(([callSid, s]) => [
        callSid,
        { streamSid: s.streamSid, role: s.role }
      ])
    ),
    lastActivityAt: session.lastActivityAt,
  });
});

// -------------------- Startup --------------------

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Public base URL: ${PUBLIC_BASE_URL}`);
});