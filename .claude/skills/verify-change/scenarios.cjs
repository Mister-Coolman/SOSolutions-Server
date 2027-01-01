#!/usr/bin/env node
// Call-flow scenarios for server.js with Twilio and ElevenLabs stubbed out.
//
//   node .claude/skills/verify-change/scenarios.cjs            # all scenarios
//   node .claude/skills/verify-change/scenarios.cjs hangup     # names containing "hangup"
//   SERVER=/path/to/other/server.js node .../scenarios.cjs     # e.g. compare against main
//
// Each scenario gets a fresh server process (the dial limit is 5/min per IP).
// Results are written to .verification/scenarios.json. Exit code 1 on failure.
'use strict';
const { fork } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');

const REPO = path.resolve(__dirname, '../../..');
const SERVER = process.env.SERVER ? path.resolve(process.env.SERVER) : path.join(REPO, 'server.js');
const STUB = path.join(__dirname, 'stub-services.cjs');
const WebSocket = require(path.join(REPO, 'node_modules/ws'));
const APP_KEY = 'test-app-key';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ask the OS for a free port so concurrent harness runs never share one.
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

async function startServer() {
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    TWILIO_ACCOUNT_SID: 'AC_test', TWILIO_AUTH_TOKEN: 'test-token',
    TWILIO_API_KEY: 'SK_test', TWILIO_API_SECRET: 'test-secret', TWIML_APP_SID: 'AP_test',
    TWILIO_PHONE_NUMBER: '+15550000000', PUBLIC_BASE_URL: 'https://example.test',
    DEEPGRAM_API_KEY: 'test', ELEVENLABS_API_KEY: 'test', ELEVENLABS_VOICE_ID: 'voice',
    FIREWORKS_API_KEY: 'test', APP_API_KEY: APP_KEY,
    SKIP_TWILIO_SIGNATURE_VALIDATION: 'true',
    REQUIRE_APP_ATTEST: 'false', APPLE_TEAM_ID: '', APP_BUNDLE_ID: '',
    TTS_FALLBACK_MS: '', // scenarios shorten it with s.stub({ fallbackMs })
  };
  const child = fork(SERVER, [], { env, cwd: REPO, execArgv: ['-r', STUB], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  let exited = false;
  child.once('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !exited; i++) {
    try { await fetch(`${base}/health`); up = true; break; } catch { await sleep(100); }
  }
  if (!up) {
    child.kill();
    throw new Error(`server did not start on port ${port}${exited ? ' (process exited)' : ''}:\n${log}`);
  }

  const json = { 'content-type': 'application/json', 'x-app-key': APP_KEY };
  const s = {
    base,
    log: () => log,
    // App-facing routes (JSON + app key).
    post: (route, body) => fetch(base + route, { method: 'POST', headers: json, body: JSON.stringify(body) }),
    // Twilio webhooks (form-encoded; signature checks are skipped in this harness).
    twilio: (route, body) => fetch(base + route, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body),
    }),
    conf: (sessionId, conferenceSid, event, label, callSid) => s.twilio('/conference-events', {
      ConferenceSid: conferenceSid, FriendlyName: `room_${sessionId}`, CallSid: callSid || '',
      StatusCallbackEvent: event, ParticipantLabel: label || '',
    }),
    sessions: async () => (await (await fetch(`${base}/health`)).json()).sessions,
    events: () => new Promise((r) => { child.once('message', r); child.send('events'); }),
    stub: (msg) => child.send(msg),
    appSocket: async (sessionId) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/app?sessionId=${sessionId}`, { headers: { 'x-app-key': APP_KEY } });
      const messages = [];
      ws.on('message', (m) => messages.push(JSON.parse(m)));
      await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
      return { ws, messages, register: () => ws.send(JSON.stringify({ type: 'register', sessionId })) };
    },
    stop: () => child.kill(),
  };
  return s;
}

// Each scenario returns a list of [ok, description] checks.
const scenarios = {
  async 'boot-and-health'(s) {
    const res = await fetch(`${s.base}/health`);
    return [[res.status === 200, `GET /health -> ${res.status}`]];
  },

  async 'intro-omits-unknown-location'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', location: 'Unknown location' });
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await sleep(200);
    const intro = (await s.events()).find((e) => e[0] === 'tts');
    return [[intro && !/located at/.test(intro[1]), `intro: ${intro && intro[1]}`]];
  },

  async 'intro-includes-real-location'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', location: '1 Main St Albany NY' });
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await sleep(200);
    const intro = (await s.events()).find((e) => e[0] === 'tts');
    return [[intro && intro[1].includes('located at 1 Main St Albany NY'), `intro: ${intro && intro[1]}`]];
  },

  async 'dispatcher-hangup-ends-conference-and-frees-session'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'conference-start', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await s.twilio('/call-status', { CallSid: 'CA_callee', CallStatus: 'completed' });
    await sleep(100);
    const ended = (await s.events()).some((e) => e[0] === 'conference.update' && e[1] === 'CF1' && e[2] === 'completed');
    await s.conf('s1', 'CF1', 'participant-leave', 'callee-s1', 'CA_callee');
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'conference-end');
    const left = await s.sessions();
    return [[ended, 'conference ended when dispatcher hung up'], [left === 0, `sessions after conference-end: ${left}`]];
  },

  async 'busy-ends-conference'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.twilio('/call-status', { CallSid: 'CA_callee', CallStatus: 'busy' });
    await sleep(100);
    const ended = (await s.events()).some((e) => e[0] === 'conference.update' && e[1] === 'CF1');
    return [[ended, 'conference ended on busy']];
  },

  async 'late-leave-does-not-recreate-session'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    await s.twilio('/call-status', { CallSid: 'CA_callee', CallStatus: 'completed' });
    await s.conf('s1', 'CF1', 'conference-end');
    const before = await s.sessions();
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    const after = await s.sessions();
    return [[before === 0 && after === 0, `sessions before/after late leave: ${before}/${after}`]];
  },

  async 'reply-while-ringing-rejected'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    const r = await s.post('/speak', { sessionId: 's1', text: 'I need an ambulance' });
    return [[r.status === 409, `POST /speak while ringing -> ${r.status}`]];
  },

  async 'hangup-while-ringing-cancels-dispatcher-leg'(s) {
    const app = await s.appSocket('s1');
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    const r = await s.post('/end-call', { sessionId: 's1' });
    await sleep(150);
    const canceled = (await s.events()).some((e) => e[0] === 'calls.update' && e[2] === 'canceled');
    const told = app.messages.some((m) => m.type === 'call-ending');
    app.ws.close();
    return [[r.status === 200 && canceled, 'ringing leg canceled'], [told, 'app told to hang up right away']];
  },

  async 'app-drop-while-ringing-cancels-dispatcher-leg'(s) {
    // The app's leg disconnects (network drop, failure) before the dispatcher answers,
    // with no /end-call: the conference ends, and the ringing leg must not be left behind.
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'conference-start', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'conference-end');
    await sleep(150);
    const canceled = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee' && e[2] === 'canceled');
    return [[canceled, 'ringing dispatcher leg canceled when the conference ended']];
  },

  async 'app-drop-during-dial-cancels-dispatcher-leg'(s) {
    // The app's leg drops while calls.create for the dispatcher is still in flight.
    s.stub({ createDelayMs: 300 });
    const started = s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await sleep(50);
    await s.conf('s1', 'CF1', 'conference-start', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'conference-end');
    const r = await started;
    s.stub({ createDelayMs: 0 });
    await sleep(150);
    const canceled = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee' && e[2] === 'canceled');
    const left = await s.sessions();
    return [
      [canceled, 'dispatcher leg dialed after the app left is canceled'],
      [r.status === 409, `POST /start-session -> ${r.status}`],
      [left === 0, `sessions left: ${left}`],
    ];
  },

  async 'app-socket-close-during-dial-keeps-call'(s) {
    // The app's WebSocket drops during the dial, before its leg's join webhook: the session
    // is freed as empty, but the call is live and must not be canceled.
    const app = await s.appSocket('s1');
    app.register();
    await sleep(50);
    s.stub({ createDelayMs: 300 });
    const started = s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await sleep(50);
    app.ws.close();
    const r = await started;
    s.stub({ createDelayMs: 0 });
    await sleep(150);
    const canceled = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee');
    const left = await s.sessions();
    return [
      [r.status === 200, `POST /start-session -> ${r.status}`],
      [!canceled, 'dispatcher leg not canceled'],
      [left === 1, `session kept: ${left}`],
    ];
  },

  async 'session-recreated-during-dial-keeps-dispatcher-leg'(s) {
    // The app's socket closes (session freed), then its leg's late join recreates the
    // session, all while the dial is in flight: the dial must land on the live session,
    // so a hang-up can still cancel the ringing leg.
    const app = await s.appSocket('s1');
    app.register();
    await sleep(50);
    s.stub({ createDelayMs: 300 });
    const started = s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await sleep(50);
    app.ws.close();
    await sleep(50);
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    const r = await started;
    s.stub({ createDelayMs: 0 });
    await s.post('/end-call', { sessionId: 's1' });
    await sleep(150);
    const canceled = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee' && e[2] === 'canceled');
    return [[r.status === 200, `POST /start-session -> ${r.status}`], [canceled, 'hang-up cancels the ringing leg']];
  },

  async 'app-leave-socket-close-then-end-during-dial'(s) {
    // Leave, then the socket closes (session would be empty), then conference-end, all
    // while the dial is in flight: the end must still be recorded and the dial canceled.
    const app = await s.appSocket('s1');
    app.register();
    await sleep(50);
    s.stub({ createDelayMs: 300 });
    const started = s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await sleep(50);
    await s.conf('s1', 'CF1', 'conference-start', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    app.ws.close();
    await sleep(50);
    await s.conf('s1', 'CF1', 'conference-end');
    const r = await started;
    s.stub({ createDelayMs: 0 });
    await sleep(150);
    const canceled = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee' && e[2] === 'canceled');
    const left = await s.sessions();
    return [
      [r.status === 409, `POST /start-session -> ${r.status}`],
      [canceled, 'dispatcher leg canceled'],
      [left === 0, `sessions left: ${left}`],
    ];
  },

  async 'duplicate-start-session-dials-once'(s) {
    s.stub({ createDelayMs: 200 });
    const first = s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await sleep(50);
    const second = await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const r1 = await first;
    s.stub({ createDelayMs: 0 });
    const dials = (await s.events()).filter((e) => e[0] === 'calls.create').length;
    return [[r1.status === 200 && second.status === 409, `statuses ${r1.status}/${second.status}`], [dials === 1, `dials: ${dials}`]];
  },

  async 'stale-conference-end-ignored'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'conference-start', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF_OTHER', 'conference-end');
    await sleep(150);
    const touched = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee');
    return [[!touched, 'end of another conference leaves the ringing leg alone']];
  },

  async 'conference-end-after-answer-does-not-cancel'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await s.conf('s1', 'CF1', 'participant-leave', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'conference-end');
    await sleep(150);
    const touched = (await s.events()).some((e) => e[0] === 'calls.update' && e[1] === 'CA_callee');
    return [[!touched, 'answered leg left to endConferenceOnExit']];
  },

  async 'reply-after-answer-then-rejected-during-goodbye'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', callerNumber: '+15559876543' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    const ok = await s.post('/speak', { sessionId: 's1', text: 'hello' });
    await s.post('/end-call', { sessionId: 's1' });
    const late = await s.post('/speak', { sessionId: 's1', text: 'one more thing' });
    await sleep(100);
    const goodbye = (await s.events()).some(
      (e) => e[0] === 'tts' && /reach them back at 1 5 5 5 9 8 7 6 5 4 3\. Again, 1 5 5 5 9 8 7 6 5 4 3\./.test(e[1])
    );
    return [
      [ok.status === 200, `reply after answer -> ${ok.status}`],
      [late.status === 409, `reply during goodbye -> ${late.status}`],
      [goodbye, 'goodbye includes callback number'],
    ];
  },

  async 'join-webhook-lag-still-plays-goodbye'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', callerNumber: '+15559876543' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    s.stub({ inConf: ['CF1:CA_callee'] }); // joined per Twilio, webhook not delivered
    await sleep(50);
    const reply = await s.post('/speak', { sessionId: 's1', text: 'hello' });
    await s.post('/end-call', { sessionId: 's1' });
    await sleep(150);
    const ev = await s.events();
    const cut = ev.some((e) => e[0] === 'calls.update');
    const goodbye = ev.some((e) => e[0] === 'tts' && /reach them back/.test(e[1]));
    return [[reply.status === 200, `reply -> ${reply.status}`], [!cut && goodbye, `goodbye played (cut off=${cut})`]];
  },

  async 'reconnect-recovers-answered-state'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    s.stub({ inConf: ['CF1:CA_callee'] }); // webhook lost while the socket was down
    await sleep(50);
    const app = await s.appSocket('s1');
    app.register();
    await sleep(300);
    const regs = app.messages.filter((m) => m.event === 'registered').map((m) => m.calleeJoined);
    app.ws.close();
    return [[regs[regs.length - 1] === true, `registered.calleeJoined sequence: ${regs.join(',')}`]];
  },

  async 'registrations-do-not-flood-twilio'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    const app = await s.appSocket('s1');
    for (let i = 0; i < 20; i++) app.register();
    await sleep(300);
    const count = async () => (await s.events()).filter((e) => e[0] === 'participant.fetch').length;
    const afterRegs = await count();
    s.stub({ inConf: ['CF1:CA_callee'] });
    await sleep(50);
    await s.post('/end-call', { sessionId: 's1' });
    await sleep(150);
    const afterHangup = await count();
    app.ws.close();
    return [
      [afterRegs === 1, `20 registrations -> ${afterRegs} Twilio lookup(s)`],
      [afterHangup === 2, `hang-up still does its own lookup (${afterHangup} total)`],
    ];
  },

  async 'conference-events-are-valid-and-identical'(s) {
    // Twilio accepts only these statusCallbackEvent values; only the first
    // participant's settings apply, so both legs must ask for the same events.
    const valid = new Set(['start', 'end', 'join', 'leave', 'mute', 'hold', 'modify', 'speaker', 'announcement']);
    const lists = {};
    for (const leg of ['app-join', 'callee-join']) {
      const xml = await (await s.twilio(`/twiml/${leg}?sessionId=s1`, {})).text();
      lists[leg] = (xml.match(/statusCallbackEvent="([^"]*)"/) || [])[1] || '';
    }
    const bad = Object.values(lists).flatMap((l) => l.split(' ')).filter((v) => !valid.has(v));
    return [
      [bad.length === 0, `only documented values (invalid: ${bad.join(', ') || 'none'})`],
      [lists['app-join'] === lists['callee-join'], `both legs: "${lists['app-join']}" / "${lists['callee-join']}"`],
      [/\bstart\b/.test(lists['callee-join']) && /\bend\b/.test(lists['callee-join']), 'callee leg includes start/end'],
    ];
  },

  async 'announcement-fail-unblocks-queue-and-reports'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro starts playing
    await sleep(150);
    const reply = await s.post('/speak', { sessionId: 's1', text: 'hello' }); // queued behind the intro
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    const before = await played();
    await s.conf('s1', 'CF1', 'announcement-fail', 'callee-s1', 'CA_callee'); // intro couldn't play
    await sleep(150);
    const after = await played();
    const err = app.messages.find((m) => m.type === 'speaking' && m.state === 'error');
    app.ws.close();
    return [
      [reply.status === 200, `reply queued -> ${reply.status}`],
      [after === before + 1, `next announcement started right away (${before} -> ${after})`],
      [err && err.reason === 'announcement-failed', `app told: ${err ? JSON.stringify({ state: err.state, reason: err.reason }) : 'nothing'}`],
    ];
  },

  async 'goodbye-announcement-fail-still-ends-call'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done
    await s.post('/end-call', { sessionId: 's1' }); // goodbye starts
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-fail', 'callee-s1', 'CA_callee'); // goodbye couldn't play
    await sleep(150);
    const ending = app.messages.find((m) => m.type === 'call-ending');
    app.ws.close();
    return [[ending && ending.reason === 'tts-failed', `call-ending: ${ending ? `reason=${ending.reason}` : 'not sent'}`]];
  },

  async 'stale-announcement-event-is-ignored'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    await s.post('/speak', { sessionId: 's1', text: 'one' });
    await s.post('/speak', { sessionId: 's1', text: 'two' });
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done -> 'one' plays
    await sleep(150);
    const afterIntro = await played();
    // A late duplicate for the intro, generated a minute ago, arrives while 'one' plays.
    await s.twilio('/conference-events', {
      ConferenceSid: 'CF1', FriendlyName: 'room_s1', CallSid: 'CA_callee', ParticipantLabel: 'callee-s1',
      StatusCallbackEvent: 'announcement-fail', Timestamp: new Date(Date.now() - 60000).toUTCString(),
    });
    await sleep(150);
    const afterStale = await played();
    const errored = app.messages.some((m) => m.type === 'speaking' && m.state === 'error');
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // 'one' done -> 'two' plays
    await sleep(150);
    const afterOne = await played();
    app.ws.close();
    return [
      [afterStale === afterIntro, `stale event didn't skip ahead (${afterIntro} -> ${afterStale})`],
      [!errored, 'no error reported for the stale event'],
      [afterOne === afterIntro + 1, `real end still advances (${afterStale} -> ${afterOne})`],
    ];
  },

  async 'duplicate-announcement-callback-is-ignored'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    await s.post('/speak', { sessionId: 's1', text: 'one' });
    await s.post('/speak', { sessionId: 's1', text: 'two' });
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    // Twilio delivers the intro's end twice (same SequenceNumber, current Timestamp).
    const introEnd = {
      ConferenceSid: 'CF1', FriendlyName: 'room_s1', CallSid: 'CA_callee', ParticipantLabel: 'callee-s1',
      StatusCallbackEvent: 'announcement-fail', SequenceNumber: '7', Timestamp: new Date().toUTCString(),
    };
    await s.twilio('/conference-events', introEnd); // intro failed -> 'one' plays
    await sleep(150);
    const afterIntro = await played();
    await s.twilio('/conference-events', introEnd); // duplicate while 'one' plays
    await sleep(150);
    const afterDup = await played();
    const errors = app.messages.filter((m) => m.type === 'speaking' && m.state === 'error').length;
    app.ws.close();
    return [
      [afterDup === afterIntro, `duplicate didn't skip 'one' (${afterIntro} -> ${afterDup})`],
      [errors === 1, `one error reported, not two (${errors})`],
    ];
  },

  async 'both-target-waits-for-every-leg'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done
    const both = await s.post('/speak', { sessionId: 's1', text: 'both', target: 'both' });
    await s.post('/speak', { sessionId: 's1', text: 'next' }); // queued
    await sleep(150);
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    const start = await played();
    await s.conf('s1', 'CF1', 'announcement-end', 'app-s1', 'CA_app'); // app leg done first
    await sleep(150);
    const afterApp = await played();
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee');
    await sleep(150);
    const afterCallee = await played();
    return [
      [both.status === 200, `both -> ${both.status}`],
      [afterApp === start, `one leg done: queue waits (${start} -> ${afterApp})`],
      [afterCallee === start + 1, `all legs done: next plays (${afterApp} -> ${afterCallee})`],
    ];
  },

  async 'queued-reply-rejected-by-twilio-is-reported'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    const announces = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    const one = await s.post('/speak', { sessionId: 's1', text: 'one' }); // queued behind intro
    await s.post('/speak', { sessionId: 's1', text: 'two' });
    s.stub({ failAnnounce: 1 }); // Twilio rejects the next announcement ('one')
    await sleep(50);
    const before = await announces();
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done
    await sleep(200);
    const err = app.messages.find((m) => m.type === 'speaking' && m.state === 'error' && m.reason === 'announcement-failed');
    const after = await announces(); // rejected updates are recorded as participant.update.failed
    const errs = app.messages.filter((m) => m.type === 'speaking' && m.state === 'error' && m.reason === 'announcement-failed').length;
    app.ws.close();
    return [
      [one.status === 200, `'one' accepted (queued) -> ${one.status}`],
      [err && err.text === 'one', `app told 'one' was dropped: ${err ? err.text : 'nothing'}`],
      [errs === 1, `reported once (${errs})`],
      [after === before + 1, `queue moved on to 'two' (announcements ${before} -> ${after})`],
    ];
  },

  async 'queued-goodbye-rejected-by-twilio-still-ends-call'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    await s.post('/end-call', { sessionId: 's1' }); // goodbye queued behind intro
    s.stub({ failAnnounce: 1 });
    await sleep(50);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done
    await sleep(200);
    const endings = app.messages.filter((m) => m.type === 'call-ending');
    const ending = endings[0];
    app.ws.close();
    return [
      [ending && ending.reason === 'tts-failed', `call-ending: ${ending ? `reason=${ending.reason}` : 'not sent'}`],
      [endings.length === 1, `sent once (${endings.length})`],
    ];
  },

  async 'reply-rejected-at-once-is-reported-only-by-http'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done, queue idle
    await sleep(100);
    s.stub({ failAnnounce: 1 });
    await sleep(50);
    const one = await s.post('/speak', { sessionId: 's1', text: 'one' }); // plays at once, rejected
    await sleep(150);
    const wsReport = app.messages.some((m) => m.type === 'speaking' && m.reason === 'announcement-failed');
    app.ws.close();
    return [
      [one.status >= 500, `/speak -> ${one.status} (expect 5xx)`],
      [!wsReport, 'no announcement-failed over the WebSocket (would mark a second bubble)'],
    ];
  },

  async 'intro-synthesis-failure-is-reported'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', location: '1 Main St Albany NY' });
    const app = await s.appSocket('s1');
    s.stub({ failTts: 1 });
    await sleep(50);
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro synthesis fails
    await sleep(200);
    const err = app.messages.find((m) => m.type === 'speaking' && m.state === 'error' && m.reason === 'announcement-failed');
    app.ws.close();
    return [[err && err.text.includes('1 Main St Albany NY'), `app told the intro failed: ${err ? 'yes, with its text' : 'nothing'}`]];
  },

  async 'intro-rejected-at-once-is-reported'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', location: '1 Main St Albany NY' });
    const app = await s.appSocket('s1');
    s.stub({ failAnnounce: 1 });
    await sleep(50);
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // Twilio rejects the intro
    await sleep(200);
    const errs = app.messages.filter((m) => m.type === 'speaking' && m.state === 'error' && m.reason === 'announcement-failed');
    app.ws.close();
    return [
      [errs.length === 1 && errs[0].text.includes('1 Main St Albany NY'), `app told the intro failed (${errs.length} report(s))`],
    ];
  },

  async 'hang-up-reports-dropped-replies'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    s.stub({ inConf: ['CF1:CA_callee'] });
    const one = await s.post('/speak', { sessionId: 's1', text: 'one' }); // queued behind the intro
    await s.post('/end-call', { sessionId: 's1' }); // drops 'one', queues the goodbye
    await sleep(150);
    const err = app.messages.find((m) => m.type === 'speaking' && m.state === 'error' && m.text === 'one');
    app.ws.close();
    return [
      [one.status === 200, `'one' accepted (queued) -> ${one.status}`],
      [err && err.reason === 'announcement-failed', `app told 'one' was dropped: ${err ? err.detail : 'nothing'}`],
    ];
  },

  async 'reply-rejected-at-once-is-reported-before-next-starts'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // intro done, queue idle
    await sleep(100);
    s.stub({ inConf: ['CF1:CA_callee'], failAnnounce: 1 });
    await sleep(50);
    // 'one' plays at once and Twilio rejects it; 'two' arrives meanwhile and is queued.
    const [one, two] = await Promise.all([
      s.post('/speak', { sessionId: 's1', text: 'one' }),
      sleep(5).then(() => s.post('/speak', { sessionId: 's1', text: 'two' })),
    ]);
    await sleep(150);
    const seq = app.messages.filter((m) => m.type === 'speaking' && (m.text === 'one' || m.text === 'two'))
      .map((m) => `${m.state}:${m.text}`);
    app.ws.close();
    const errOne = seq.indexOf('error:one');
    const startTwo = seq.indexOf('start:two');
    return [
      [one.status >= 500 && two.status === 200, `/speak one -> ${one.status}, two -> ${two.status}`],
      [errOne >= 0 && (startTwo < 0 || errOne < startTwo), `'one' failed before 'two' started: ${seq.join(', ')}`],
    ];
  },

  async 'late-end-after-fallback-is-not-credited-to-next-item'(s) {
    s.stub({ fallbackMs: 400 }); // the intro's end never arrives in time
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(100);
    s.stub({ fallbackMs: 0 });
    await s.post('/speak', { sessionId: 's1', text: 'one' }); // queued behind intro
    await s.post('/speak', { sessionId: 's1', text: 'two' });
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    // Fallback gives up on the intro -> 'one' plays, cutting the intro off.
    for (let t = 0; t < 80 && (await played()) < 2; t++) await sleep(25);
    const afterFallback = await played();
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // the cut-off intro's end
    await sleep(150);
    const afterLate = await played();
    await sleep(1200); // 'one' (pause + audio) has had time to play
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // 'one' done
    await sleep(150);
    const afterOne = await played();
    const failed = app.messages.some((m) => m.type === 'speaking' && m.reason === 'announcement-failed');
    app.ws.close();
    return [
      [afterFallback === 2, `fallback moved on to 'one' (${afterFallback} announcements)`],
      [afterLate === afterFallback, `intro's late end didn't skip 'one' (${afterFallback} -> ${afterLate})`],
      [afterOne === afterFallback + 1, `'one''s own end plays 'two' (${afterLate} -> ${afterOne})`],
      [!failed, "no reply reported as not delivered (the swallowed event was an end)"],
    ];
  },

  async 'fail-swallowed-after-fallback-is-still-reported'(s) {
    s.stub({ fallbackMs: 400 }); // intro and 'one' both time out
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(100);
    await s.post('/speak', { sessionId: 's1', text: 'one' }); // queued behind intro
    await sleep(500); // fallback gives up on the intro -> 'one' plays
    // 'one' really fails at once; it looks like the cut-off intro's end, so it's held back.
    await s.conf('s1', 'CF1', 'announcement-fail', 'callee-s1', 'CA_callee');
    await sleep(600); // 'one''s fallback fires
    const err = app.messages.find((m) => m.type === 'speaking' && m.state === 'error' && m.reason === 'announcement-failed');
    app.ws.close();
    return [[err && err.text === 'one', `app told 'one' failed: ${err ? err.text : 'nothing'}`]];
  },

  async 'late-end-after-fallback-and-rejected-item-is-ignored'(s) {
    s.stub({ fallbackMs: 400 }); // the intro's end never arrives in time
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(100);
    s.stub({ fallbackMs: 0 });
    for (const text of ['one', 'two', 'three']) await s.post('/speak', { sessionId: 's1', text });
    s.stub({ failAnnounce: 1 }); // Twilio rejects 'one', so 'two' starts straight after
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    for (let t = 0; t < 80 && (await played()) < 2; t++) await sleep(25); // fallback gives up on the intro
    const afterFallback = await played();
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee'); // the cut-off intro's end
    await sleep(150);
    const afterLate = await played();
    return [
      [afterFallback === 2, `intro then 'two' played (${afterFallback} announcements)`],
      [afterLate === afterFallback, `intro's late end didn't skip 'two' (${afterFallback} -> ${afterLate})`],
    ];
  },

  async 'fail-swallowed-then-old-end-still-reports-failure'(s) {
    s.stub({ fallbackMs: 400 }); // the intro's end never arrives in time
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const app = await s.appSocket('s1');
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee'); // intro plays
    await sleep(100);
    s.stub({ fallbackMs: 0 });
    await s.post('/speak', { sessionId: 's1', text: 'one' }); // queued behind intro
    const played = () => s.events().then((ev) => ev.filter((e) => e[0] === 'participant.update' && e[2].announceUrl).length);
    for (let t = 0; t < 80 && (await played()) < 2; t++) await sleep(25); // fallback -> 'one' plays
    // 'one' fails at once (held back as possibly the intro's), then the cut-off intro's
    // end arrives, stamped just before 'one' started, and completes 'one'.
    await s.conf('s1', 'CF1', 'announcement-fail', 'callee-s1', 'CA_callee');
    await sleep(50);
    await s.twilio('/conference-events', {
      ConferenceSid: 'CF1', FriendlyName: 'room_s1', CallSid: 'CA_callee', ParticipantLabel: 'callee-s1',
      StatusCallbackEvent: 'announcement-end', Timestamp: new Date(Date.now() - 1000).toUTCString(),
    });
    await sleep(150);
    const err = app.messages.find((m) => m.type === 'speaking' && m.state === 'error' && m.reason === 'announcement-failed');
    app.ws.close();
    return [[err && err.text === 'one', `app told 'one' may not have played: ${err ? err.text : 'nothing'}`]];
  },

  async 'lookup-counts-only-connected-participants'(s) {
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    s.stub({ inConf: ['CF1:CA_callee'], participantStatus: 'complete' }); // Twilio reports a finished leg
    await sleep(50);
    const reply = await s.post('/speak', { sessionId: 's1', text: 'hello' });
    const fetched = (await s.events()).some((e) => e[0] === 'participant.fetch' && e[2] === 'CA_callee');
    s.stub({ participantStatus: 'connected' });
    await sleep(2100); // past the lookup throttle
    const again = await s.post('/speak', { sessionId: 's1', text: 'hello' });
    return [
      [fetched, 'Twilio was asked about the participant'],
      [reply.status === 409, `participant 'complete' -> ${reply.status} (expect 409)`],
      [again.status === 200, `participant 'connected' -> ${again.status} (expect 200)`],
    ];
  },

  async 'media-stream-requires-session-token'(s) {
    const port = new URL(s.base).port;
    // Resolves with the close code, or 'open' if the server kept the socket after `start`.
    const stream = (start, extra) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/media-stream`);
      ws.on('error', () => {});
      ws.on('close', (code) => resolve(code));
      ws.on('open', () => {
        if (extra) ws.send(extra);
        ws.send(JSON.stringify({ event: 'start', start }));
        setTimeout(() => { if (ws.readyState === WebSocket.OPEN) { resolve('open'); ws.close(); } }, 300);
      });
    });
    const start = (sessionId, callSid, token) => ({
      streamSid: 'MZ1', callSid, customParameters: { sessionId, role: 'callee', ...(token ? { token } : {}) },
    });
    const before = await s.sessions();
    const forgedNew = await stream(start('made-up', 'CA_evil'));
    const afterForged = await s.sessions();
    const oversized = await stream(start('made-up-2', 'CA_evil'), 'x'.repeat(200 * 1024));

    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const twiml = await (await s.twilio('/twiml/callee-join?sessionId=s1', { CallSid: 'CA_callee' })).text();
    const token = (/name="token" value="([^"]+)"/.exec(twiml) || [])[1];
    const noToken = await stream(start('s1', 'CA_evil'));
    const wrongToken = await stream(start('s1', 'CA_evil', 'guess'));
    const otherLeg = await stream(start('s1', 'CA_evil', token));
    const info = await (await fetch(`${s.base}/sessions/s1`, { headers: { 'x-app-key': APP_KEY } })).json();
    const legit = await stream(start('s1', 'CA_callee', token));
    return [
      [forgedNew === 1008, `start for an unknown session -> ${forgedNew} (expect 1008)`],
      [afterForged === before, `sessions before/after forged start: ${before}/${afterForged}`],
      [oversized === 1009, `200 KB message -> ${oversized} (expect 1009)`],
      [!!token && token.length >= 40, 'callee-join TwiML carries a stream token'],
      [noToken === 1008 && wrongToken === 1008, `known session, no/wrong token -> ${noToken}/${wrongToken}`],
      [otherLeg === 1008, `right token, other CallSid -> ${otherLeg}`],
      [info.calleeCallSid === 'CA_callee' && !Object.keys(info.streams).length,
        `calleeCallSid ${info.calleeCallSid}, streams ${Object.keys(info.streams)}`],
      [legit === 'open', `Twilio's own start -> ${legit}`],
    ];
  },

  async 'hangup-rechecks-after-stale-lookup'(s) {
    s.stub({ inConf: [], fetchDelayMs: 400 });
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567', callerNumber: '+15559876543' });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    const app = await s.appSocket('s1');
    app.register(); // lookup starts while ringing; will come back "not joined"
    await sleep(50);
    s.stub({ inConf: ['CF1:CA_callee'], fetchDelayMs: 0 }); // dispatcher answers, webhook lags
    await sleep(20);
    await s.post('/end-call', { sessionId: 's1' }); // while the stale lookup is in flight
    await sleep(600);
    const ev = await s.events();
    const cut = ev.some((e) => e[0] === 'calls.update');
    const goodbye = ev.some((e) => e[0] === 'tts' && /reach them back/.test(e[1]));
    app.ws.close();
    return [[!cut && goodbye, `cut off=${cut}, goodbye=${goodbye}`]];
  },

  async 'speech-normalization-and-voice-settings'(s) {
    await s.post('/start-session', {
      sessionId: 's1',
      to: '+15551234567',
      callerNumber: '+15559876543',
      location: '123 N. Oak Dr., Apt. 4B, Hartford, CT',
    });
    await s.conf('s1', 'CF1', 'participant-join', 'app-s1', 'CA_app');
    await s.conf('s1', 'CF1', 'participant-join', 'callee-s1', 'CA_callee');
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee');
    await s.post('/speak', {
      sessionId: 's1',
      text: 'Floor 2\n(555) 234-5678 or 1(800) 555-0199 or 1800-555-0199 near 123 E St NW, St. Mary Blvd, 100 Park Ave. Call my Dr. for 3 ct scans. I took 2 pills Dr. Smith gave me, coords 37.7749295, -122.4194155',
    });
    await sleep(150);
    await s.conf('s1', 'CF1', 'announcement-end', 'callee-s1', 'CA_callee');
    await s.post('/end-call', { sessionId: 's1' });
    await sleep(150);

    const tts = (await s.events()).filter((e) => e[0] === 'tts');
    const [intro, reply, goodbye] = tts;
    const isClear = (vs) => vs && vs.stability === 0.75 && vs.similarity_boost === 0.75 && vs.speed === 0.9;
    return [
      [
        intro && intro[1].includes('located at 123 north Oak Drive, Apartment 4B, Hartford, CT.'),
        `intro normalized: ${intro && intro[1]}`,
      ],
      [intro && isClear(intro[2]), `intro voice_settings: ${JSON.stringify(intro && intro[2])}`],
      [
        reply &&
          reply[1].includes('Floor 2\n5 5 5 2 3 4 5 6 7 8 or 1 8 0 0 5 5 5 0 1 9 9 or 1 8 0 0 5 5 5 0 1 9 9') &&
          reply[1].includes('near 123 E St NW, St. Mary Boulevard, 100 Park Avenue.') &&
          reply[1].includes('Call my Dr. for 3 ct scans. I took 2 pills Dr. Smith gave me, coords 37.7749295, negative 122.4194155'),
        `reply normalized: ${reply && reply[1]}`,
      ],
      [reply && reply[2] === null, `reply voice_settings omitted: ${JSON.stringify(reply && reply[2])}`],
      [
        goodbye &&
          goodbye[1].includes('You can reach them back at 1 5 5 5 9 8 7 6 5 4 3. Again, 1 5 5 5 9 8 7 6 5 4 3.'),
        `goodbye normalized & repeated: ${goodbye && goodbye[1]}`,
      ],
      [goodbye && isClear(goodbye[2]), `goodbye voice_settings: ${JSON.stringify(goodbye && goodbye[2])}`],
    ];
  },

  async 'malformed-ws-url-rejected-without-crash'(s) {
    const port = new URL(s.base).port;
    const outcome = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}//`);
      ws.once('open', () => { ws.close(); resolve('open'); });
      ws.once('unexpected-response', (_req, res) => resolve(`rejected:${res.statusCode}`));
      ws.once('error', (err) => resolve(`error:${err.message}`));
    });
    const health = await fetch(`${s.base}/health`);
    return [
      [outcome === 'rejected:401', `WS upgrade with path // -> ${outcome} (expect rejected:401)`],
      [health.status === 200, `server still alive: GET /health -> ${health.status}`],
    ];
  },

  async 'deepgram-buffers-initial-audio-before-open'(s) {
    const port = new URL(s.base).port;
    s.stub({ dgOpenDelayMs: 250 });
    const app = await s.appSocket('s1');
    app.register();
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const twiml = await (await s.twilio('/twiml/callee-join?sessionId=s1', { CallSid: 'CA_callee' })).text();
    const token = (/name="token" value="([^"]+)"/.exec(twiml) || [])[1];

    const mediaWs = new WebSocket(`ws://127.0.0.1:${port}/media-stream`);
    await new Promise((r, j) => { mediaWs.once('open', r); mediaWs.once('error', j); });
    mediaWs.send(JSON.stringify({
      event: 'start',
      start: { streamSid: 'MZ1', callSid: 'CA_callee', customParameters: { sessionId: 's1', role: 'callee', token } },
    }));
    // Send audio immediately while Deepgram waitForOpen() is still pending.
    for (const chunk of ['first', 'words', 'here']) {
      mediaWs.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from(chunk).toString('base64') } }));
    }
    await sleep(400);
    s.stub({ dgTranscript: '911 what is your emergency' });
    await sleep(100);

    const mediaFrames = (await s.events()).filter((e) => e[0] === 'dg.media').map((e) => e[3]);
    const paused = app.messages.some((m) => m.type === 'captions-status' && m.status === 'paused');
    const transcript = app.messages.find((m) => m.type === 'transcription' && m.transcript === '911 what is your emergency');
    mediaWs.send(JSON.stringify({ event: 'stop' }));
    await sleep(30);
    // Final transcript flushed by Deepgram after CloseStream must still reach the app.
    s.stub({ dgTranscript: 'stay on the line' });
    await sleep(50);
    const finalTranscript = app.messages.find((m) => m.type === 'transcription' && m.transcript === 'stay on the line');
    mediaWs.close();
    app.ws.close();
    return [
      [mediaFrames.join(',') === 'first,words,here', `buffered frames flushed in order: ${mediaFrames.join(',')}`],
      [!paused, `no captions-status paused during normal initial open (paused=${paused})`],
      [!!transcript && transcript.isFinal === true, `transcript delivered to app: ${transcript ? transcript.transcript : 'none'}`],
      [!!finalTranscript, `final transcript after stop delivered: ${finalTranscript ? finalTranscript.transcript : 'none'}`],
    ];
  },

  async 'deepgram-reconnects-mid-call-and-flushes-buffer'(s) {
    const port = new URL(s.base).port;
    s.stub({ dgReconnectBaseMs: 50 });
    const app = await s.appSocket('s1');
    app.register();
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const twiml = await (await s.twilio('/twiml/callee-join?sessionId=s1', { CallSid: 'CA_callee' })).text();
    const token = (/name="token" value="([^"]+)"/.exec(twiml) || [])[1];

    const mediaWs = new WebSocket(`ws://127.0.0.1:${port}/media-stream`);
    await new Promise((r, j) => { mediaWs.once('open', r); mediaWs.once('error', j); });
    mediaWs.send(JSON.stringify({
      event: 'start',
      start: { streamSid: 'MZ1', callSid: 'CA_callee', customParameters: { sessionId: 's1', role: 'callee', token } },
    }));
    await sleep(100);
    mediaWs.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from('before-drop').toString('base64') } }));
    await sleep(50);

    // Drop Deepgram mid-call; fail the first retry to exercise backoff, then succeed.
    s.stub({ dgFailConnect: 1, dgDrop: true });
    await sleep(30);
    mediaWs.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from('gap-1').toString('base64') } }));
    mediaWs.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from('gap-2').toString('base64') } }));

    // Wait for backoff retry 1 (50ms, fails) + retry 2 (100ms, succeeds).
    await sleep(350);
    mediaWs.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from('after-reconnect').toString('base64') } }));
    await sleep(50);
    s.stub({ dgTranscript: 'help is on the way' });
    await sleep(100);

    const ev = await s.events();
    const opens = ev.filter((e) => e[0] === 'dg.open').map((e) => e[1]);
    const mediaByConn = ev.filter((e) => e[0] === 'dg.media').map((e) => `${e[1]}:${e[3]}`);
    const statuses = app.messages.filter((m) => m.type === 'captions-status').map((m) => m.status);
    const transcript = app.messages.find((m) => m.type === 'transcription' && m.transcript === 'help is on the way');
    mediaWs.send(JSON.stringify({ event: 'stop' }));
    mediaWs.close();
    app.ws.close();
    const secondConn = opens[1];
    return [
      [opens.length === 2, `Deepgram opened twice (initial + reconnect): ${opens.join(',')}`],
      [statuses.join(',') === 'paused,active', `captions-status sequence: ${statuses.join(',')}`],
      [
        mediaByConn.join(',') === `1:before-drop,${secondConn}:gap-1,${secondConn}:gap-2,${secondConn}:after-reconnect`,
        `frames delivered without loss: ${mediaByConn.join(',')}`,
      ],
      [!!transcript, `captions resumed after reconnect: ${transcript ? transcript.transcript : 'none'}`],
    ];
  },

  async 'deepgram-ring-buffer-bounded-to-5s'(s) {
    const port = new URL(s.base).port;
    s.stub({ dgOpenDelayMs: 300 });
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const twiml = await (await s.twilio('/twiml/callee-join?sessionId=s1', { CallSid: 'CA_callee' })).text();
    const token = (/name="token" value="([^"]+)"/.exec(twiml) || [])[1];

    const mediaWs = new WebSocket(`ws://127.0.0.1:${port}/media-stream`);
    await new Promise((r, j) => { mediaWs.once('open', r); mediaWs.once('error', j); });
    mediaWs.send(JSON.stringify({
      event: 'start',
      start: { streamSid: 'MZ1', callSid: 'CA_callee', customParameters: { sessionId: 's1', role: 'callee', token } },
    }));
    // Send 60 x 1000-byte frames (60 KB > 40 KB 5-second cap) before Deepgram opens.
    for (let i = 0; i < 60; i++) {
      const buf = Buffer.alloc(1000, 0x7f);
      buf.write(`f${String(i).padStart(2, '0')}`, 0, 'utf8');
      mediaWs.send(JSON.stringify({ event: 'media', media: { payload: buf.toString('base64') } }));
    }
    await sleep(450);

    const frames = (await s.events()).filter((e) => e[0] === 'dg.media');
    const totalBytes = frames.reduce((sum, e) => sum + e[2], 0);
    const firstTag = frames[0] ? frames[0][3].slice(0, 3) : 'none';
    const lastTag = frames[frames.length - 1] ? frames[frames.length - 1][3].slice(0, 3) : 'none';
    mediaWs.send(JSON.stringify({ event: 'stop' }));
    mediaWs.close();
    return [
      [totalBytes === 40000, `buffered bytes capped at 40000 (got ${totalBytes})`],
      [firstTag === 'f20' && lastTag === 'f59', `oldest evicted, newest kept: ${firstTag}..${lastTag}`],
    ];
  },

  async 'deepgram-stops-reconnecting-when-call-ends'(s) {
    const port = new URL(s.base).port;
    s.stub({ dgReconnectBaseMs: 40, dgFailConnect: 10 });
    await s.post('/start-session', { sessionId: 's1', to: '+15551234567' });
    const twiml = await (await s.twilio('/twiml/callee-join?sessionId=s1', { CallSid: 'CA_callee' })).text();
    const token = (/name="token" value="([^"]+)"/.exec(twiml) || [])[1];

    const mediaWs = new WebSocket(`ws://127.0.0.1:${port}/media-stream`);
    await new Promise((r, j) => { mediaWs.once('open', r); mediaWs.once('error', j); });
    mediaWs.send(JSON.stringify({
      event: 'start',
      start: { streamSid: 'MZ1', callSid: 'CA_callee', customParameters: { sessionId: 's1', role: 'callee', token } },
    }));
    await sleep(100); // initial attempt failed and reconnect timer is active
    mediaWs.send(JSON.stringify({ event: 'stop' }));
    mediaWs.close();
    await sleep(50);
    const createsAtStop = (await s.events()).filter((e) => e[0] === 'dg.create').length;
    await sleep(250);
    const createsLater = (await s.events()).filter((e) => e[0] === 'dg.create').length;
    return [
      [createsAtStop >= 1, `at least one attempt before stop (${createsAtStop})`],
      [createsLater === createsAtStop, `no reconnect attempts after stream stopped (${createsAtStop} -> ${createsLater})`],
    ];
  },
};

(async () => {
  const filters = process.argv.slice(2);
  const names = Object.keys(scenarios).filter((n) => !filters.length || filters.some((f) => n.includes(f)));
  const results = [];
  let failed = 0;
  for (const name of names) {
    let s = null;
    let checks;
    try {
      s = await startServer();
      checks = await scenarios[name](s);
    } catch (err) {
      checks = [[false, s ? `threw: ${err.message}` : `boot failed: ${err.message.split('\n')[0]}`]];
    }
    if (s) s.stop();
    const ok = checks.every(([pass]) => pass);
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    for (const [pass, desc] of checks) console.log(`     ${pass ? 'ok ' : 'NOT'} ${desc}`);
    if (!ok && s) console.log(s.log().split('\n').slice(-15).map((l) => `     | ${l}`).join('\n'));
    results.push({ name, ok, checks: checks.map(([pass, desc]) => ({ pass: !!pass, desc })) });
  }
  const outDir = path.join(REPO, '.verification');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'scenarios.json'), JSON.stringify({ server: SERVER, node: process.version, at: new Date().toISOString(), results }, null, 2));
  console.log(`\n${names.length - failed}/${names.length} scenarios passed. Evidence: .verification/scenarios.json`);
  process.exit(failed ? 1 : 0);
})();
