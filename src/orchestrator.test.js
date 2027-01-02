import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { CwsAgentBridge } from './orchestrator.js';
import { CwsHttpClient } from './transport/http.js';
import { createDeduper } from './transport/ws.js';
import { memoryStorage } from './providers.js';

// Keep tests hermetic regardless of ambient CWS env config.
for (const k of ['COCO_API_URL', 'COCO_API_KEY', 'COCO_ORG_ID', 'COCO_USER_TOKEN',
  'COCO_AUTH_TOKEN', 'COCO_API_PREFIX', 'COCO_DEVICE_ID', 'COCO_CLIENT_VERSION', 'COCO_RPC_LOG']) {
  delete process.env[k];
}
process.env.COCO_RPC_LOG = '0';   // silence the http client's stdout RPC log

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

// Fetch that routes by URL/method and records every call. Responses are
// D8-wrapped ({data, request_id}) so the http client's envelope unwrap fires.
function routingFetch(routes = []) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({ url, method, opts });
    for (const r of routes) {
      if (r.match(url, method)) {
        const status = r.status ?? 200;
        const body = JSON.stringify(r.body ?? { data: r.data ?? {}, request_id: 'r' });
        return mkRes(status, body);
      }
    }
    // Default: empty D8 single envelope.
    return mkRes(200, JSON.stringify({ data: {}, request_id: 'r' }));
  };
  fn.calls = calls;
  return fn;
}
function mkRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    async text() { return body; },
    async arrayBuffer() { return Buffer.from(body); },
  };
}

// Minimal fake of the `ws` socket the WsClient drives (mirrors ws.test.js).
class FakeWebSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.closed = false;
    this.terminateCount = 0;
  }
  ping() {}
  terminate() { this.terminateCount += 1; }
  send() {}
  close() { this.closed = true; }
}

function flush(n = 4) {
  // Drain the microtask + immediate queues so the async inbound chain settles.
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => (++i >= n ? resolve() : setImmediate(tick));
    setImmediate(tick);
  });
}

function baseOrg(overrides = {}) {
  return {
    // No `slug` field — orgs are keyed by org_id end to end. The whole suite
    // therefore runs org_id-only; see the dedicated legacy-slug-ignored test.
    org_id: 'org1',
    org_name: 'Org One',
    self: { member_id: 'self1', display_name: 'Bot' },
    owner: { member_id: 'owner1', name: 'Owner' },
    access: { dmPolicy: 'open' },
    ...overrides,
  };
}

function makeHttp(routes) {
  const fetch = routingFetch(routes);
  const http = new CwsHttpClient({ baseUrl: 'http://api.test', fetch, logger: quietLogger });
  http.setApiKey('test-key'); // short-circuit the token manager
  return { http, fetch };
}

function makeBridge({ http, orgConfigs, inbound, callbacks = {}, reporters = {}, ws = {}, storage, logger = quietLogger }) {
  const sockets = [];
  const bridge = new CwsAgentBridge({
    http,
    ws: {
      baseUrl: 'wss://test/ws',
      urlProvider: async () => 'wss://test/ws?ticket=t',
      wsFactory: () => { const s = new FakeWebSocket(); sockets.push(s); return s; },
      ...ws,
    },
    orgConfigs,
    providers: { inbound, logger, ...(storage ? { storage } : {}) },
    // syncSelf reports ready immediately so the self-name hydration barrier
    // resolves on the first attempt (no retry backoff) in tests.
    callbacks: { syncSelf: async () => ({ nameReady: true }), ...callbacks },
    reporters: { metrics: false, frameMetrics: false, markReadOnDeliver: false, ...reporters },
  });
  return { bridge, sockets };
}

const msgFrame = (over = {}) => ({
  type: 'message',
  payload: { id: 'm1', conversation_id: 'c1', sender_id: 'u1', ...over },
});

test('inbound message frame flows dedupe → normalize → access-policy → deliver', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m1$/.test(u),
      data: { id: 'm1', sender_id: 'u1', seq: 7, type: 'text', inbox_seq: 7,
        content: { content_type: 'text', body: { text: 'hello' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u),
      data: { id: 'c1', type: 'dm', name: 'DM' } },
  ]);
  const delivered = [];
  const inbound = { deliver: async (msg, endpoint, priority) => { delivered.push({ msg, endpoint, priority }); return { ok: true }; } };

  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame());
  await flush();

  assert.equal(delivered.length, 1, 'deliver called once');
  const d = delivered[0];
  assert.equal(d.msg.conversationId, 'c1');
  assert.equal(d.msg.conversationType, 'dm');
  assert.equal(d.msg.messageId, 'm1');
  assert.equal(d.msg.senderId, 'u1');
  assert.equal(d.msg.text, 'hello', 'normalized text extracted from detail');
  assert.equal(d.msg.decision.handle, true);
  assert.match(d.msg.decision.reason, /dm:open/);
  assert.equal(d.endpoint, 'c1', 'endpoint formatted from the conversation');
  assert.ok(d.msg.message, 'raw merged frame passed through for the adapter');
  assert.equal(d.msg.orgId, 'org1', 'inbound object carries orgId = org_id');
  assert.equal('orgSlug' in d.msg, false, 'no deprecated orgSlug alias — org_id only');

  // Dedupe: re-injecting the same message id delivers nothing more.
  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 1, 'duplicate message_id deduped');

  await bridge.stop();
});

test('orgs are keyed by org_id end to end; a legacy `slug` field is ignored', async () => {
  const { http } = makeHttp([
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m1$/.test(u),
      data: { id: 'm1', sender_id: 'u1', seq: 7, type: 'text', inbox_seq: 7,
        content: { content_type: 'text', body: { text: 'hello' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u),
      data: { id: 'c1', type: 'dm', name: 'DM' } },
  ]);
  const delivered = [];
  const inbound = { deliver: async (msg, endpoint) => { delivered.push({ msg, endpoint }); return { ok: true }; } };

  // An org carrying a DIFFERENT, vestigial `slug` alongside its org_id. The SDK
  // must key everything by org_id ('orgX') and completely ignore the slug.
  const org = baseOrg({ org_id: 'orgX', slug: 'legacy-slug' });
  const { bridge } = makeBridge({ http, orgConfigs: [org], inbound });
  await bridge.start();

  // Driving by org_id works…
  bridge.injectFrame('orgX', msgFrame());
  await flush();
  assert.equal(delivered.length, 1, 'frame delivered when keyed by org_id');
  assert.equal(delivered[0].msg.orgId, 'orgX');

  // …and the legacy slug is NOT a valid key.
  assert.throws(() => bridge.injectFrame('legacy-slug', msgFrame()),
    /injectFrame: org "legacy-slug" not started/,
    'the vestigial slug is not usable as an org key');

  await bridge.stop();
});

test('access-policy rejection does NOT call deliver (and posts a reject notice)', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m1$/.test(u),
      data: { id: 'm1', sender_id: 'stranger', seq: 3, type: 'text',
        content: { content_type: 'text', body: { text: 'hi' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u),
      data: { id: 'c1', type: 'dm' } },
    // reject-notice POST (owner-policy drop with userNotice) — accept it.
    { match: (u, m) => m === 'POST' && /\/conversations\/c1\/messages$/.test(u),
      data: { id: 'reject1' } },
  ]);
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };

  // dmPolicy 'owner' with a bound owner → a stranger's DM is rejected.
  const org = baseOrg({ access: { dmPolicy: 'owner' } });
  const { bridge } = makeBridge({ http, orgConfigs: [org], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame({ sender_id: 'stranger' }));
  await flush();

  assert.equal(delivered.length, 0, 'rejected message never delivered');
  const posted = fetch.calls.some(c => c.method === 'POST' && /\/conversations\/c1\/messages$/.test(c.url));
  assert.ok(posted, 'a reject notice was posted to cws-core');

  await bridge.stop();
});

test('reconnect (onOpen with a warm sync_seq) triggers a /sync catch-up', async () => {
  const { http, fetch } = makeHttp([
    // /sync sweep returns one event then stops.
    { match: (u, m) => m === 'POST' && /\/sync$/.test(u),
      data: { events: [{ message_id: 'm9', conversation_id: 'c1', seq: 6 }], has_more: false, next_cursor: 6 } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m9$/.test(u),
      data: { id: 'm9', sender_id: 'u1', seq: 6, type: 'text',
        content: { content_type: 'text', body: { text: 'missed' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u),
      data: { id: 'c1', type: 'dm' } },
    { match: (u, m) => m === 'POST' && /\/sync\/ack$/.test(u), data: {} },
  ]);
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };

  // loadSession seeds a warm cursor so onOpen takes the reconnect (catch-up) path.
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [baseOrg()], inbound,
    callbacks: { loadSession: async () => ({ sync_seq: 5 }) },
  });
  await bridge.start();
  await flush();

  // Drive the WS open on the fake socket → onOpen → syncMissedEvents.
  assert.ok(sockets[0], 'a socket was created');
  sockets[0].emit('open');
  await flush(8);

  const syncCalled = fetch.calls.some(c => c.method === 'POST' && /\/sync$/.test(c.url));
  assert.ok(syncCalled, 'reconnect ran a /sync catch-up sweep');
  assert.equal(delivered.length, 1, 'the caught-up event flowed through the pipeline to deliver');
  assert.equal(delivered[0].messageId, 'm9');
  assert.equal(delivered[0].via, 'sync');

  await bridge.stop();
});

test('start() arms periodic timers and stop() clears them + all orgs', async () => {
  const { http } = makeHttp([]);
  const inbound = { deliver: async () => ({ ok: true }) };
  const runtimeState = { async getMetrics() { return {}; } };

  const bridge = new CwsAgentBridge({
    http,
    ws: {
      baseUrl: 'wss://test/ws',
      urlProvider: async () => 'wss://test/ws?ticket=t',
      wsFactory: () => new FakeWebSocket(),
    },
    orgConfigs: [baseOrg()],
    providers: { inbound, runtimeState, logger: quietLogger },
    callbacks: { syncSelf: async () => ({ nameReady: true }) },
    // metrics + frame-metrics timers both armed.
    reporters: { metrics: true, frameMetrics: true, metricsIntervalMs: 60000 },
  });

  await bridge.start();
  assert.ok(bridge._timers.length >= 2, 'metrics + frame-metrics timers armed');
  assert.equal(bridge._orgs.size, 1, 'one org runtime record');

  await bridge.stop();
  assert.equal(bridge._timers.length, 0, 'all periodic timers cleared');
  assert.equal(bridge._orgs.size, 0, 'all org records torn down');
  assert.equal(bridge._liveOrgCount, 0);
});

test('send() posts an AGENT_TEXT to the endpoint conversation and returns messageId', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'POST' && /\/conversations\/c5\/messages$/.test(u),
      data: { id: 'out1' } },
  ]);
  const inbound = { deliver: async () => ({ ok: true }) };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });

  const res = await bridge.send('c5|reply:p9', 'hi there', { orgId: 'org1' });
  assert.equal(res.messageId, 'out1');
  const call = fetch.calls.find(c => c.method === 'POST' && /\/conversations\/c5\/messages$/.test(c.url));
  assert.ok(call, 'posted to the right conversation');
  const body = JSON.parse(call.opts.body);
  assert.equal(body.type, 'AGENT_TEXT');
  assert.equal(body.content.body.text, 'hi there');
  assert.equal(body.parent_id, 'p9', 'reply parent parsed from endpoint');
});

test('system recall frame is policy-gated and handed to onSystemNotice (not deliver)', async () => {
  const { http } = makeHttp([
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u),
      data: { id: 'c1', type: 'dm' } },
  ]);
  const delivered = [];
  const notices = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };
  const org = baseOrg({ access: { dmPolicy: 'open' } });
  const { bridge } = makeBridge({
    http, orgConfigs: [org], inbound,
    callbacks: { onSystemNotice: (o, ev) => notices.push(ev) },
  });
  await bridge.start();

  bridge.injectFrame('org1', {
    type: 'system',
    payload: { event: 'message.recalled', conversation_id: 'c1', data: { message_id: 'm1', recalled_by: 'u1' } },
  });
  await flush();

  assert.equal(delivered.length, 0, 'system notices do not go through InboundDelivery');
  assert.equal(notices.length, 1, 'onSystemNotice fired');
  assert.equal(notices[0].kind, 'recall');
  assert.equal(notices[0].conversationId, 'c1');
  assert.equal(notices[0].messageId, 'm1');

  await bridge.stop();
});

// ── P1-1: delivery failure must NOT prematurely commit dedupe/ledger/cursor ──
// The dedupe + inbox-ledger + sync cursor are "consumed" markers. They must
// commit ONLY on deliver {ok:true} or a terminal policy reject — never on an
// {ok:false} or a thrown deliver(), or the message is lost (redelivery blocked).

// Full detail + conversation routes for a c1/m1 message that carries inbox_seq.
function m1Routes(text = 'hi') {
  return [
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m1$/.test(u),
      data: { id: 'm1', sender_id: 'u1', seq: 7, type: 'text', inbox_seq: 7,
        content: { content_type: 'text', body: { text }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u),
      data: { id: 'c1', type: 'dm' } },
  ];
}

test('P1-1(a,c,d): deliver {ok:false} is not deduped; redelivered on replay, then committed once', async () => {
  const { http } = makeHttp(m1Routes());
  const results = [{ ok: false, failureClass: 'wake_failed', retryAfterMs: 500 }, { ok: true }];
  let attempt = 0;
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return results[attempt++] ?? { ok: true }; } };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 1, 'first delivery attempted (returned ok:false)');

  // Replay same message-id: NOT deduped because the failed attempt never committed.
  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 2, 'redelivered after the failed attempt (dedupe/ledger not committed)');

  // Third replay lands after the eventual success → deduped, no double-commit.
  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 2, 'deduped after a successful delivery (single commit)');

  await bridge.stop();
});

test('P1-1(b): a thrown deliver() is not swallowed — not deduped, redelivered', async () => {
  const { http } = makeHttp(m1Routes());
  let attempt = 0;
  const delivered = [];
  const inbound = { deliver: async (msg) => {
    delivered.push(msg);
    if (attempt++ === 0) throw new Error('wake boom');
    return { ok: true };
  } };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 1, 'first attempt threw');

  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 2, 'redelivered after a thrown deliver() (no swallow, no premature dedupe)');

  await bridge.stop();
});

test('P1-1: a failed delivery during /sync does NOT advance the sync cursor or ack', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'POST' && /\/sync$/.test(u),
      data: { events: [{ message_id: 'm9', conversation_id: 'c1', seq: 6 }], has_more: false, next_cursor: 6 } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m9$/.test(u),
      data: { id: 'm9', sender_id: 'u1', seq: 6, type: 'text', inbox_seq: 6,
        content: { content_type: 'text', body: { text: 'missed' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u), data: { id: 'c1', type: 'dm' } },
    { match: (u, m) => m === 'POST' && /\/sync\/ack$/.test(u), data: {} },
  ]);
  const saved = [];
  const inbound = { deliver: async () => ({ ok: false, failureClass: 'wake_failed' }) };
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [baseOrg()], inbound,
    callbacks: {
      loadSession: async () => ({ sync_seq: 5 }),
      saveSession: (orgId, partial) => saved.push(partial),
    },
  });
  await bridge.start();
  await flush();
  sockets[0].emit('open');   // reconnect → syncMissedEvents from seq 5
  await flush(8);

  const advanced = saved.some(p => typeof p.sync_seq === 'number' && p.sync_seq >= 6);
  assert.equal(advanced, false, 'sync cursor did NOT advance past the failed event');
  const acked = fetch.calls.some(c => c.method === 'POST' && /\/sync\/ack$/.test(c.url));
  assert.equal(acked, false, 'no /sync/ack posted for a message that failed delivery');

  await bridge.stop();
});

test('P1-1: a terminal policy reject DOES commit dedupe (consumed, not redelivered)', async () => {
  const { http } = makeHttp([
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m1$/.test(u),
      data: { id: 'm1', sender_id: 'stranger', seq: 3, type: 'text', inbox_seq: 3,
        content: { content_type: 'text', body: { text: 'hi' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u), data: { id: 'c1', type: 'dm' } },
    { match: (u, m) => m === 'POST' && /\/conversations\/c1\/messages$/.test(u), data: { id: 'reject1' } },
  ]);
  let rejectPosts = 0;
  const origFetch = http._fetch;
  http._fetch = async (url, opts) => {
    if ((opts?.method || 'GET') === 'POST' && /\/conversations\/c1\/messages$/.test(url)) rejectPosts++;
    return origFetch(url, opts);
  };
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };
  const org = baseOrg({ access: { dmPolicy: 'owner' } });
  const { bridge } = makeBridge({ http, orgConfigs: [org], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame({ sender_id: 'stranger' }));
  await flush();
  assert.equal(delivered.length, 0, 'rejected message never delivered');
  assert.equal(rejectPosts, 1, 'one reject notice posted');

  // Replay: the reject was terminal/consumed → deduped → no second reject notice.
  bridge.injectFrame('org1', msgFrame({ sender_id: 'stranger' }));
  await flush();
  assert.equal(rejectPosts, 1, 'policy reject committed dedupe — no re-processing on replay');

  await bridge.stop();
});

// ── P1-3: async adapter callbacks must be awaited + caught ────────────────────

test('P1-3: rejecting onSystemNotice is caught, not deduped (retried), no unhandledRejection', async () => {
  const rejections = [];
  const onUnhandled = (e) => rejections.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { http } = makeHttp([
      { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u), data: { id: 'c1', type: 'dm' } },
    ]);
    let calls = 0;
    const inbound = { deliver: async () => ({ ok: true }) };
    const { bridge } = makeBridge({
      http, orgConfigs: [baseOrg({ access: { dmPolicy: 'open' } })], inbound,
      callbacks: { onSystemNotice: async () => { calls += 1; if (calls === 1) throw new Error('notice boom'); } },
    });
    await bridge.start();

    const recall = {
      type: 'system',
      payload: { event: 'message.recalled', conversation_id: 'c1', data: { message_id: 'm1', recalled_by: 'u1' } },
    };
    bridge.injectFrame('org1', recall);
    await flush();
    assert.equal(calls, 1, 'onSystemNotice invoked and awaited');

    bridge.injectFrame('org1', recall);
    await flush();
    assert.equal(calls, 2, 'event NOT deduped after the rejecting callback — retried on replay');

    bridge.injectFrame('org1', recall);
    await flush();
    assert.equal(calls, 2, 'deduped after the notice eventually succeeded (single commit)');

    await flush(6);
    assert.equal(rejections.length, 0, 'no unhandledRejection escaped from onSystemNotice');

    await bridge.stop();
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('P1-3: rejecting onConfigEvent is awaited + caught (no unhandledRejection), retried on replay', async () => {
  const rejections = [];
  const onUnhandled = (e) => rejections.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { http } = makeHttp([]);
    let calls = 0;
    const inbound = { deliver: async () => ({ ok: true }) };
    const { bridge } = makeBridge({
      http, orgConfigs: [baseOrg()], inbound,
      callbacks: { onConfigEvent: async () => { calls += 1; throw new Error('config boom'); } },
    });
    await bridge.start();

    const frame = {
      type: 'system',
      payload: { event: 'agent.config.dm_policy_changed', data: { agent_member_id: 'self1', policy: 'allowlist' } },
    };
    bridge.injectFrame('org1', frame);
    await flush();
    assert.equal(calls, 1, 'onConfigEvent invoked and awaited');

    // Config events are not consumed by a failed callback → retried on replay.
    bridge.injectFrame('org1', frame);
    await flush();
    assert.equal(calls, 2, 'config event retried after the rejecting callback');

    await flush(6);
    assert.equal(rejections.length, 0, 'no unhandledRejection escaped from onConfigEvent');

    await bridge.stop();
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

// ── P1-A: atomic reserve — concurrent same-id delivery is EXACTLY once ────────
// The reservation is a SYNCHRONOUS check-and-claim taken before the first await
// (message-detail fetch / conversation fetch), so two handlers racing on the
// same id can never both reach deliver()/onSystemNotice(). With the old peek-only
// has() both would read "not seen" (commit happens post-deliver) and double-fire.

test('P1-A: two concurrent handlers for the SAME message id deliver exactly once', async () => {
  const { http } = makeHttp(m1Routes());
  let release;
  const gate = new Promise((r) => { release = r; });
  const delivered = [];
  // deliver hangs on a gate so BOTH frames are in-flight simultaneously if the
  // claim is not atomic.
  const inbound = { deliver: async (msg) => { delivered.push(msg); await gate; return { ok: true }; } };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  // Fire the same message id twice back-to-back with NO await in between.
  bridge.injectFrame('org1', msgFrame());
  bridge.injectFrame('org1', msgFrame());
  await flush();

  assert.equal(delivered.length, 1, 'concurrent same-id claimed atomically → delivered exactly once');
  release();
  await flush();
  assert.equal(delivered.length, 1, 'still exactly once after the in-flight delivery completes');

  await bridge.stop();
});

test('P1-A: two concurrent system frames for the SAME event fire onSystemNotice once', async () => {
  const { http } = makeHttp([
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u), data: { id: 'c1', type: 'dm' } },
  ]);
  const notices = [];
  const inbound = { deliver: async () => ({ ok: true }) };
  const { bridge } = makeBridge({
    http, orgConfigs: [baseOrg({ access: { dmPolicy: 'open' } })], inbound,
    callbacks: { onSystemNotice: async (o, ev) => { notices.push(ev); } },
  });
  await bridge.start();

  const recall = {
    type: 'system',
    payload: { event: 'message.recalled', conversation_id: 'c1', data: { message_id: 'm1', recalled_by: 'u1' } },
  };
  bridge.injectFrame('org1', recall);
  bridge.injectFrame('org1', recall);
  await flush();

  assert.equal(notices.length, 1, 'concurrent same system event → onSystemNotice fired exactly once');

  await bridge.stop();
});

test('P1-A: a failed deliver releases the reservation → a later replay redelivers', async () => {
  const { http } = makeHttp(m1Routes());
  const results = [{ ok: false, failureClass: 'wake_failed' }, { ok: true }];
  let attempt = 0;
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return results[attempt++] ?? { ok: true }; } };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 1, 'first attempt failed (reservation released, not committed)');

  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 2, 'reservation was released → replay re-reserved and redelivered');

  await bridge.stop();
});

// ── P1-B: only a LITERAL {ok:true} is success ────────────────────────────────
// {}, undefined, {ok:"yes"}, {ok:1} etc. are malformed/absent acks → retryable
// failures (no commit, redelivered). The old `res?.ok !== false` treated all of
// these as success and silently committed.

test('P1-B: {}, undefined, {ok:"yes"}, {ok:1} are failures; only {ok:true} commits', async () => {
  const { http } = makeHttp(m1Routes());
  const results = [{}, undefined, { ok: 'yes' }, { ok: 1 }, { ok: true }];
  let attempt = 0;
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return results[attempt++]; } };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  // Each malformed ack must NOT commit → the message is redelivered on replay,
  // right up until the literal {ok:true} (attempt 5) finally commits it.
  for (let i = 1; i <= 5; i++) {
    bridge.injectFrame('org1', msgFrame());
    await flush();
    assert.equal(delivered.length, i, `attempt ${i}: non-true ack (${JSON.stringify(results[i - 1])}) redelivered`);
  }

  // A 6th replay after the {ok:true} commit is deduped — committed exactly once.
  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 5, 'committed exactly once on {ok:true}; no redelivery afterwards');

  await bridge.stop();
});

test('P1-B: the /sync catch-up path also treats a malformed ack as failure (no cursor advance)', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'POST' && /\/sync$/.test(u),
      data: { events: [{ message_id: 'm9', conversation_id: 'c1', seq: 6 }], has_more: false, next_cursor: 6 } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m9$/.test(u),
      data: { id: 'm9', sender_id: 'u1', seq: 6, type: 'text', inbox_seq: 6,
        content: { content_type: 'text', body: { text: 'missed' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u), data: { id: 'c1', type: 'dm' } },
    { match: (u, m) => m === 'POST' && /\/sync\/ack$/.test(u), data: {} },
  ]);
  const saved = [];
  // deliver returns {} — malformed ack; under strict ok:true this is a failure.
  const inbound = { deliver: async () => ({}) };
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [baseOrg()], inbound,
    callbacks: {
      loadSession: async () => ({ sync_seq: 5 }),
      saveSession: (orgId, partial) => saved.push(partial),
    },
  });
  await bridge.start();
  await flush();
  sockets[0].emit('open');
  await flush(8);

  const advanced = saved.some(p => typeof p.sync_seq === 'number' && p.sync_seq >= 6);
  assert.equal(advanced, false, 'malformed ack ({}) did NOT advance the sync cursor');
  const acked = fetch.calls.some(c => c.method === 'POST' && /\/sync\/ack$/.test(c.url));
  assert.equal(acked, false, 'no /sync/ack for a message whose ack was malformed');

  await bridge.stop();
});

// ── P1: a non-atomic (legacy plain-function) callbacks.dedupe is REJECTED ──────
// A plain check-and-record function records the id at reserve and cannot release
// it, so a {ok:false} deliver followed by a replay is permanently suppressed
// (the message is lost after one attempt). A warning is not a fix — the SDK now
// throws at construction so the mistake surfaces immediately.
function newBridge({ http, orgConfigs, inbound, callbacks = {}, logger = quietLogger }) {
  return new CwsAgentBridge({
    http,
    ws: { baseUrl: 'wss://test/ws', urlProvider: async () => 'wss://test/ws?ticket=t', wsFactory: () => new FakeWebSocket() },
    orgConfigs,
    providers: { inbound, logger },
    callbacks: { syncSelf: async () => ({ nameReady: true }), ...callbacks },
    reporters: { metrics: false, frameMetrics: false, markReadOnDeliver: false },
  });
}

test('P1: constructing with a legacy plain-function dedupe THROWS (non-atomic rejected)', () => {
  const { http } = makeHttp(m1Routes());
  const seen = new Set();
  // Legacy shape: a bare callable with NO reserve()/commit()/release().
  const legacyDedupe = (id) => { if (seen.has(id)) return true; seen.add(id); return false; };
  const inbound = { deliver: async () => ({ ok: true }) };

  assert.throws(
    () => newBridge({ http, orgConfigs: [baseOrg()], inbound, callbacks: { dedupe: legacyDedupe } }),
    /custom dedupe must implement reserve\/commit\/release; pass none to use the built-in atomic deduper/,
    'a non-atomic deduper is rejected at construction',
  );
});

test('P1: a partial (reserve/commit but no release) dedupe also THROWS', () => {
  const { http } = makeHttp(m1Routes());
  const partial = () => false;
  partial.reserve = () => true;
  partial.commit = () => {};
  // no release() → not the full atomic interface
  const inbound = { deliver: async () => ({ ok: true }) };

  assert.throws(
    () => newBridge({ http, orgConfigs: [baseOrg()], inbound, callbacks: { dedupe: partial } }),
    /custom dedupe must implement reserve\/commit\/release/,
    'a dedupe missing release() is rejected',
  );
});

test('P1: the default (no custom dedupe) and a proper atomic dedupe both construct + deliver', async () => {
  // (a) default deduper — no callbacks.dedupe supplied.
  {
    const { http } = makeHttp(m1Routes());
    const delivered = [];
    const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };
    const bridge = newBridge({ http, orgConfigs: [baseOrg()], inbound });
    await bridge.start();
    bridge.injectFrame('org1', msgFrame());
    await flush();
    assert.equal(delivered.length, 1, 'default deduper delivers');
    await bridge.stop();
  }
  // (b) a proper atomic deduper (createDeduper-shaped) supplied by the adapter.
  {
    const { http } = makeHttp(m1Routes());
    const delivered = [];
    const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };
    const atomic = createDeduper();
    const bridge = newBridge({ http, orgConfigs: [baseOrg()], inbound, callbacks: { dedupe: atomic } });
    await bridge.start();
    bridge.injectFrame('org1', msgFrame());
    await flush();
    assert.equal(delivered.length, 1, 'a supplied atomic deduper delivers');
    bridge.injectFrame('org1', msgFrame());
    await flush();
    assert.equal(delivered.length, 1, 'and still dedupes a committed duplicate');
    await bridge.stop();
  }
});

test('P1 (regression): default deduper {ok:false}-then-replay REDELIVERS (not permanently suppressed)', async () => {
  const { http } = makeHttp(m1Routes());
  const results = [{ ok: false, failureClass: 'wake_failed' }, { ok: true }];
  let attempt = 0;
  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return results[attempt++] ?? { ok: true }; } };
  const bridge = newBridge({ http, orgConfigs: [baseOrg()], inbound });
  await bridge.start();

  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 1, 'first attempt returned {ok:false} (claim released, not committed)');

  // The whole point of the atomic-deduper requirement: a failed deliver must not
  // permanently suppress the id — the replay redelivers.
  bridge.injectFrame('org1', msgFrame());
  await flush();
  assert.equal(delivered.length, 2, 'replay after {ok:false} REDELIVERED (retryable, not suppressed)');

  await bridge.stop();
});

test('config-update frame is handed to onConfigEvent (SDK does not persist)', async () => {
  const { http } = makeHttp([]);
  const inbound = { deliver: async () => ({ ok: true }) };
  const events = [];
  const { bridge } = makeBridge({
    http, orgConfigs: [baseOrg()], inbound,
    callbacks: { onConfigEvent: (o, ev) => events.push(ev) },
  });
  await bridge.start();

  bridge.injectFrame('org1', {
    type: 'system',
    payload: { event: 'agent.config.dm_policy_changed', data: { agent_member_id: 'self1', policy: 'allowlist' } },
  });
  await flush();

  assert.equal(events.length, 1, 'onConfigEvent fired');
  assert.equal(events[0].event, 'agent.config.dm_policy_changed');
  assert.equal(events[0].data.policy, 'allowlist');

  await bridge.stop();
});

// ── #4: restart with a stale session cursor must NOT lose messages ────────────
// The ledger persists acked_seq on every record (durable), but the session
// cursor only advances on the 5s onAck tick. A process that stops before that
// tick fires leaves a stale/0 session sync_seq while the ledger's acked_seq is
// higher. On restart the SDK must seed sync_seq from the ledger's durable
// acked_seq so onOpen takes the /sync catch-up path — NOT initSyncSeq (seek to
// inbox end), which would silently discard everything that arrived while down.

test('#4: restart with a stale session cursor seeds sync_seq from the ledger acked_seq (no message loss)', async () => {
  const { http } = makeHttp([
    { match: (u, m) => m === 'POST' && /\/sync$/.test(u),
      data: { events: [{ message_id: 'm9', conversation_id: 'c1', seq: 6 }], has_more: false, next_cursor: 6 } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1\/messages\/m9$/.test(u),
      data: { id: 'm9', sender_id: 'u1', seq: 6, type: 'text', inbox_seq: 6,
        content: { content_type: 'text', body: { text: 'missed during restart' }, attachments: [] } } },
    { match: (u, m) => m === 'GET' && /\/conversations\/c1$/.test(u), data: { id: 'c1', type: 'dm' } },
    { match: (u, m) => m === 'POST' && /\/sync\/ack$/.test(u), data: {} },
  ]);
  // Durable ledger recorded acked_seq=5, but the 5s onAck tick never wrote the
  // session file before the restart → loadSession returns a stale sync_seq of 0.
  const storage = memoryStorage();
  await storage.set('inbox-org1.json', JSON.stringify({ acked_seq: 5, received: [] }));

  const delivered = [];
  const inbound = { deliver: async (msg) => { delivered.push(msg); return { ok: true }; } };
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [baseOrg()], inbound, storage,
    callbacks: { loadSession: async () => ({ sync_seq: 0 }) },
  });
  await bridge.start();
  await flush();
  sockets[0].emit('open');   // WS open → onOpen path selection
  await flush(8);

  // Fix: sync_seq seeded from ledger acked_seq(5) → reconnect catch-up re-pulls
  // and delivers m9. Bug: sync_seq stays 0 → initSyncSeq seeks to inbox end and
  // m9 is discarded (delivered.length === 0).
  assert.equal(delivered.length, 1, 'the message that arrived during the restart window was recovered');
  assert.equal(delivered[0].messageId, 'm9');
  assert.equal(delivered[0].via, 'sync');

  await bridge.stop();
});

test('send() puts structured mentions at the top level of the posted body', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'POST' && /\/conversations\/c6\/messages$/.test(u),
      data: { id: 'out2' } },
  ]);
  const inbound = { deliver: async () => ({ ok: true }) };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });

  const mentions = [{ type: 'member', member_id: 'm-alice' }];
  await bridge.send('c6', 'hi @Alice', { orgId: 'org1', mentions });
  const call = fetch.calls.find(c => c.method === 'POST' && /\/conversations\/c6\/messages$/.test(c.url));
  const body = JSON.parse(call.opts.body);
  assert.deepEqual(body.mentions, mentions, 'indexed by cws-core only at the top level');
  assert.equal(body.content.body.mentions, undefined);
});

test('send() omits mentions when none are given', async () => {
  const { http, fetch } = makeHttp([
    { match: (u, m) => m === 'POST' && /\/conversations\/c7\/messages$/.test(u),
      data: { id: 'out3' } },
  ]);
  const inbound = { deliver: async () => ({ ok: true }) };
  const { bridge } = makeBridge({ http, orgConfigs: [baseOrg()], inbound });

  await bridge.send('c7', 'plain', { orgId: 'org1' });
  const call = fetch.calls.find(c => c.method === 'POST' && /\/conversations\/c7\/messages$/.test(c.url));
  assert.ok(!('mentions' in JSON.parse(call.opts.body)));
});

function inboxScenario({ session = {}, events = [], deliver, storage, lookup, logger, sync, numericIds = storage?.durable === true, org = baseOrg() } = {}) {
  const requests = [];
  const acks = [];
  const delivered = [];
  const { http } = makeHttp([
    { match: (url) => /\/conversations\/c1$/.test(url), data: { id: 'c1', type: 'dm' } },
    { match: (url) => /\/conversations\/c2$/.test(url), data: { id: 'c2', type: 'dm' } },
  ]);
  const get = http.getForOrg.bind(http);
  http.getForOrg = async (org, path) => {
    const match = (numericIds ? /\/messages\/(\d+)$/ : /\/messages\/m(\d+)$/).exec(path);
    if (!match) return get(org, path);
    const seq = Number(match[1]);
    await lookup?.(seq);
    return {
      id: numericIds ? seq : 'm' + seq, sender_id: 'u1', inbox_seq: seq, seq, type: 'text',
      content: { content_type: 'text', body: { text: 'hello' } },
    };
  };
  const post = http.postForOrg.bind(http);
  http.postForOrg = async (org, path, body) => {
    if (path.endsWith('/sync/ack')) acks.push(body.seq);
    if (!path.endsWith('/sync')) return post(org, path, body);
    requests.push(body.since_seq);
    await sync?.(body.since_seq);
    const available = events.filter((event) => event.seq > body.since_seq);
    return { events: available.slice(0, body.limit), has_more: available.length > body.limit };
  };
  return {
    ...makeBridge({
      http, orgConfigs: [org], storage, logger,
      callbacks: {
        loadSession: async () => session,
        saveSession: (_org, partial) => Object.assign(session, partial),
      },
      inbound: { deliver: async (message) => {
        delivered.push(message.messageId);
        return deliver ? deliver(message) : { ok: true };
      } },
    }),
    requests, delivered, acks,
  };
}

function inboxEvents(count, numericIds = false) {
  return Array.from({ length: count }, (_, index) => ({
    seq: index + 1, message_id: numericIds ? index + 1 : 'm' + (index + 1), conversation_id: 'c1',
  }));
}

async function openInbox(t, scenario) {
  t.after(() => scenario.bridge.stop());
  await scenario.bridge.start();
  await flush();
  scenario.sockets[0].emit('open');
  await flush();
}

test('marked inbox delivers backlog in order and resumes from its saved cursor', async (t) => {
  const session = { inbox_started: true };
  const events = inboxEvents(3);
  const first = inboxScenario({ session, events: events.slice(0, 2) });
  await openInbox(t, first);
  assert.deepEqual(first.delivered, ['m1', 'm2']);
  assert.equal(session.sync_seq, 2);
  await first.bridge.stop();
  const next = inboxScenario({ session, events });
  await openInbox(t, next);
  assert.deepEqual(next.requests, [2]);
  assert.deepEqual(next.delivered, ['m3']);
});

for (const count of [1, 2]) {
  test('initial inbox retries a failed delivery with ' + count + ' pending message(s)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let attempts = 0;
    const scenario = inboxScenario({
      session: { inbox_started: true },
      events: inboxEvents(count),
      deliver: async (message) => ({
        ok: message.messageId !== 'm' + count || ++attempts > 1,
      }),
    });
    await openInbox(t, scenario);
    assert.equal(attempts, 1);
    t.mock.timers.tick(1100);
    await flush();
    assert.equal(attempts, 2);
    assert.deepEqual(scenario.delivered, count === 1 ? ['m1', 'm1'] : ['m1', 'm2', 'm2']);
  });
}

test('initial inbox continues over the ordinary 2000-event sweep limit', async (t) => {
  const session = { inbox_started: true };
  const scenario = inboxScenario({ session, events: inboxEvents(2001) });
  await openInbox(t, scenario);
  assert.equal(scenario.delivered.length, 2001);
  assert.equal(scenario.requests.at(-1), 2000);
  assert.equal(session.sync_seq, 2001);
});

for (const session of [{}, { sync_seq: 0 }, { inbox_started: 'true' }]) {
  test('ordinary zero cursor seeks without replay or automatic retries ' + JSON.stringify(session), async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scenario = inboxScenario({ session, events: inboxEvents(2), deliver: async () => ({ ok: false }) });
    await openInbox(t, scenario);
    assert.deepEqual(scenario.requests, [0]);
    assert.deepEqual(scenario.delivered, []);
    scenario.bridge.injectFrame('org1', msgFrame({ id: 'm3' }));
    await flush();
    t.mock.timers.tick(1100);
    await flush();
    assert.deepEqual(scenario.delivered, ['m3']);
    assert.deepEqual(scenario.requests, [0]);
  });
}

for (const action of ['stop', 'disconnect']) {
  test(action + ' cancels initial inbox retry after delivery failure', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scenario = inboxScenario({
      session: { inbox_started: true },
      events: inboxEvents(1),
      deliver: async () => ({ ok: false }),
    });
    await openInbox(t, scenario);
    assert.deepEqual(scenario.delivered, ['m1']);
    if (action === 'stop') {
      await scenario.bridge.stop();
    } else {
      scenario.sockets[0].emit('close', 1006, Buffer.alloc(0));
    }
    t.mock.timers.tick(1100);
    await flush();
    assert.deepEqual(scenario.requests, [0]);
  });
}

test('marked empty inbox is fetched again on a new connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const scenario = inboxScenario({ session: { inbox_started: true }, events });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.requests, [0]);
  scenario.sockets[0].emit('close', 1006, Buffer.alloc(0));
  events.push(...inboxEvents(1));
  t.mock.timers.tick(1500);
  await flush();
  assert.equal(scenario.sockets.length, 2);
  scenario.sockets[1].emit('open');
  await flush();
  assert.deepEqual(scenario.requests, [0, 0]);
  assert.deepEqual(scenario.delivered, ['m1']);
});


function inboxFileStorage(directory) {
  return {
    async get(key) {
      try {
        return await readFile(join(directory, key), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async set(key, value) { await writeFile(join(directory, key), value); },
  };
}

test('initial inbox crash fixture', { skip: !process.env.TEST_INBOX_DIRECTORY }, async (t) => {
  const directory = process.env.TEST_INBOX_DIRECTORY;
  const storage = inboxFileStorage(directory);
  let delivered;
  const entered = new Promise((resolve) => { delivered = resolve; });
  const complete = process.env.TEST_INBOX_COMPLETE === 'yes';
  const scenario = inboxScenario({
    storage,
    session: { inbox_started: true },
    deliver: async () => {
      delivered();
      return complete ? { ok: true } : new Promise(() => {});
    },
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.requests, [0]);
  scenario.bridge.injectFrame('org1', msgFrame());
  await entered;
  if (complete) {
    const until = Date.now() + 5000;
    while (true) {
      const data = await storage.get('inbox-org1.json');
      if (data && JSON.parse(data).acked_seq === 1) break;
      assert.ok(Date.now() < until, 'completed delivery must reach the file');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  process.kill(process.pid, 'SIGKILL');
});

for (const complete of [false, true]) {
  test('initial inbox restart ' + (complete ? 'deduplicates a saved delivery' : 'recovers an interrupted delivery'), async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'inbox-restart-'));
    const storage = inboxFileStorage(directory);
    const child = spawnSync(process.execPath, [
      '--test-name-pattern=^initial inbox crash fixture$',
      fileURLToPath(import.meta.url),
    ], {
      env: {
        ...process.env,
        TEST_INBOX_DIRECTORY: directory,
        TEST_INBOX_COMPLETE: complete ? 'yes' : 'no',
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.signal, 'SIGKILL', child.stdout + child.stderr);
    const scenario = inboxScenario({
      storage, session: { inbox_started: true }, events: inboxEvents(1),
    });
    try {
      await openInbox(t, scenario);
      assert.deepEqual(scenario.requests, [complete ? 1 : 0]);
      assert.deepEqual(scenario.delivered, complete ? [] : ['m1']);
    } finally {
      await scenario.bridge.stop();
      await rm(directory, { recursive: true });
    }
  });
}

for (const dmPolicy of ['owner', 'open']) {
  test('first catch-up retries temporary detail failures with DM policy ' + dmPolicy, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let lookups = 0;
    const session = { inbox_started: true };
    const org = baseOrg({ owner: { member_id: 'u1' }, access: { dmPolicy } });
    const scenario = inboxScenario({
      session, org, events: inboxEvents(2),
      lookup: (seq) => {
        if (seq === 1 && ++lookups === 1) {
          throw Object.assign(new Error('temporarily unavailable'), { status: 503 });
        }
      },
      deliver: async (message) => {
        assert.equal(message.text, 'hello');
        return { ok: true };
      },
    });
    await openInbox(t, scenario);
    assert.deepEqual(scenario.delivered, []);
    assert.deepEqual(scenario.acks, []);
    assert.equal(session.sync_seq ?? 0, 0);
    t.mock.timers.tick(1000);
    await flush();
    assert.deepEqual(scenario.requests, [0, 0]);
    assert.deepEqual(scenario.delivered, ['m1', 'm2']);
    assert.equal(session.sync_seq, 2);
  });
}

for (const status of [403, 404]) {
  test('first catch-up skips message detail HTTP ' + status, async (t) => {
    const session = { inbox_started: true };
    const scenario = inboxScenario({
      session, events: inboxEvents(2), lookup: (seq) => {
        if (seq === 1) throw Object.assign(new Error('unavailable'), { status });
      },
    });
    await openInbox(t, scenario);
    assert.deepEqual(scenario.requests, [0]);
    assert.deepEqual(scenario.delivered, ['m2']);
    assert.equal(session.sync_seq, 2);
    assert.deepEqual(scenario.acks, [2]);
  });
}

test('unfinished first catch-up retries after reconnect with a positive cursor', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const session = { inbox_started: true };
  let attempts = 0;
  const scenario = inboxScenario({
    session, events: inboxEvents(2),
    deliver: async (message) => ({ ok: message.messageId === 'm1' || ++attempts === 3 }),
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.delivered, ['m1', 'm2']);
  scenario.sockets[0].emit('close', 1006, Buffer.alloc(0));
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(session.sync_seq, 1);
  assert.equal(attempts, 1);
  scenario.sockets[1].emit('open');
  await flush();
  assert.deepEqual(scenario.requests, [0, 1]);
  assert.equal(attempts, 2);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(scenario.requests, [0, 1, 1]);
  assert.deepEqual(scenario.delivered, ['m1', 'm2', 'm2', 'm2']);
  assert.equal(session.sync_seq, 2);
});

test('marked positive cursor after process restart only runs ordinary catch-up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scenario = inboxScenario({
    session: { sync_seq: 1, inbox_started: true },
    events: inboxEvents(2),
    deliver: async () => ({ ok: false }),
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.delivered, ['m2']);
  t.mock.timers.tick(30000);
  await flush();
  assert.deepEqual(scenario.requests, [1]);
});

test('ledger gap recovery pauses for first catch-up and resumes after it completes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
  const session = { inbox_started: true };
  const events = inboxEvents(2);
  const gapChecks = [];
  const recoveredTexts = [];
  let detailAvailable = false;
  let liveAttempts = 0;
  const scenario = inboxScenario({
    session, events,
    logger: {
      ...quietLogger,
      info: (_org, line) => {
        if (line?.includes('inbox-ledger: gap persisted')) gapChecks.push(Date.now());
      },
    },
    lookup: (seq) => {
      if (seq === 2 && !detailAvailable) {
        throw Object.assign(new Error('temporarily unavailable'), { status: 503 });
      }
    },
    deliver: async (message) => {
      if (message.messageId === 'm2') recoveredTexts.push(message.text);
      return { ok: message.messageId !== 'm4' || ++liveAttempts > 1 };
    },
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.delivered, ['m1']);
  scenario.bridge.injectFrame('org1', msgFrame({ id: 'm3' }));
  await flush();
  assert.deepEqual(scenario.delivered, ['m1', 'm3']);

  // Let the ledger observe and age the gap while the first sweep backs off.
  for (let elapsed = 0; elapsed < 15_000; elapsed += 1000) {
    t.mock.timers.tick(1000);
    await flush();
  }
  const requestsBeforeGapCheck = scenario.requests.length;
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(gapChecks.length, 1);
  assert.equal(scenario.requests.length, requestsBeforeGapCheck);
  assert.deepEqual(recoveredTexts, []);
  assert.equal(session.sync_seq, 1);

  detailAvailable = true;
  t.mock.timers.tick(11_000);
  await flush();
  assert.deepEqual(recoveredTexts, ['hello']);

  // Let the ledger clear the resolved gap before introducing another one.
  t.mock.timers.tick(4000);
  await flush();
  assert.equal(session.sync_seq, 3);
  const checksBeforeSecondGap = gapChecks.length;

  events.push(...inboxEvents(5).slice(3));
  scenario.bridge.injectFrame('org1', msgFrame({ id: 'm4' }));
  await flush();
  scenario.bridge.injectFrame('org1', msgFrame({ id: 'm5' }));
  await flush();
  assert.deepEqual(scenario.delivered, ['m1', 'm3', 'm2', 'm4', 'm5']);
  assert.equal(liveAttempts, 1);
  for (let elapsed = 0; elapsed < 20_000; elapsed += 5000) {
    t.mock.timers.tick(5000);
    await flush();
  }
  assert.equal(gapChecks.length, checksBeforeSecondGap + 1);
  assert.deepEqual(scenario.delivered, ['m1', 'm3', 'm2', 'm4', 'm5', 'm4']);
  assert.equal(scenario.requests.at(-1), 3);
  assert.equal(session.sync_seq, 5);
});

function deferredInboxDelivery() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

function heldInboxStorage(storage = memoryStorage()) {
  return { ...storage, durable: true };
}

async function holdClock(t, milliseconds) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 1000) {
    t.mock.timers.tick(Math.min(1000, milliseconds - elapsed));
    await flush();
  }
}

function enableHoldClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
}

async function reopenHeldInbox(t, scenario) {
  scenario.sockets.at(-1).emit('close', 1006, Buffer.alloc(0));
  await holdClock(t, 1000);
  scenario.sockets.at(-1).emit('open');
  await flush();
}

function assertHeldPosition(scenario, session, before) {
  assert.ok((session.sync_seq ?? 0) <= before, 'saved cursor crossed a pending message');
  assert.ok(scenario.acks.every((seq) => seq <= before), 'ack crossed a pending message');
}

async function prepareHeldInbox(t, {
  marked, storage = heldInboxStorage(), count = 2, deliver, gapOnly = false,
} = {}) {
  const session = marked ? { inbox_started: true } : { sync_seq: 1 };
  const events = inboxEvents(count + 1, true);
  events[2].conversation_id = 'c2';
  const pending = deferredInboxDelivery();
  const later = deferredInboxDelivery();
  let attempts = 0;
  const scenario = inboxScenario({
    storage, session, events: [],
    deliver: async (message) => {
      if (message.messageId === '2' && ++attempts === 1) return pending.promise;
      return deliver ? deliver(message, attempts, later) : { ok: true };
    },
  });
  // Attach the inbox after the first socket opens to model events during
  // disconnection. For the marked case the initial cursor stays at zero.
  scenario.bridge.http.postForOrg = makeHeldInboxPost(scenario, events, marked ? 0 : 1);
  await openInbox(t, scenario);
  scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
  await flush();
  assert.deepEqual(scenario.delivered, ['2']);
  scenario.inbox.available = true;
  if (!gapOnly) {
    await reopenHeldInbox(t, scenario);
    assert.ok(scenario.requests.length >= 2, 'reconnect must reach /sync');
  }
  return { scenario, session, pending, later, storage };
}

function makeHeldInboxPost(scenario, events, initialAck = 0) {
  const post = scenario.bridge.http.postForOrg.bind(scenario.bridge.http);
  let deliveredSeq = initialAck;
  scenario.inbox = { available: false };
  return async (org, path, body) => {
    if (path.endsWith('/sync/ack')) deliveredSeq = Math.max(deliveredSeq, body.seq);
    if (!path.endsWith('/sync') || !scenario.inbox.available) return post(org, path, body);
    scenario.requests.push(body.since_seq);
    const unread = events.filter((event) => event.seq > Math.max(deliveredSeq, body.since_seq));
    return { events: unread.slice(0, body.limit), has_more: unread.length > body.limit };
  };
}

for (const marked of [false, true]) {
  const mode = marked ? 'marked first catch-up' : 'ordinary catch-up';
  test(mode + ' holds the cursor through stop and replays only the interrupted message on restart', async (t) => {
    enableHoldClock(t);
    const { scenario, session, storage } = await prepareHeldInbox(t, { marked });
    assert.deepEqual(scenario.delivered, marked ? ['2', '1', '3'] : ['2', '3']);
    await holdClock(t, 5000);
    assertHeldPosition(scenario, session, 1);
    await scenario.bridge.stop();
    assertHeldPosition(scenario, session, 1);
    const restarted = inboxScenario({ session, storage, events: inboxEvents(3, true) });
    await openInbox(t, restarted);
    assert.deepEqual(restarted.delivered, ['2']);
  });

  for (const ok of [false, true]) {
    test(mode + (ok ? ' advances once after the original handler succeeds' : ' replays after handler failure without reconnect'), async (t) => {
      enableHoldClock(t);
      const { scenario, session, pending, storage } = await prepareHeldInbox(t, { marked });
      assertHeldPosition(scenario, session, 1);
      const count = scenario.requests.length;
      pending.resolve({ ok });
      await flush();
      await holdClock(t, 1000);
      assert.equal(scenario.requests.length, count + 1);
      assert.equal(scenario.delivered.filter((id) => id === '2').length, ok ? 1 : 2);
      assert.equal(session.sync_seq, 3);
      assert.equal(Math.max(...scenario.acks), 3);
      await scenario.bridge.stop();
      const restarted = inboxScenario({ session, storage, events: inboxEvents(3, true) });
      await openInbox(t, restarted);
      assert.deepEqual(restarted.delivered, []);
    });
  }

  test(mode + ' continues delivering while the original handler is pending across two reconnects', async (t) => {
    enableHoldClock(t);
    const { scenario, session, pending } = await prepareHeldInbox(t, { marked });
    assert.ok(scenario.delivered.includes('3'));
    await reopenHeldInbox(t, scenario);
    assertHeldPosition(scenario, session, 1);
    assert.equal(scenario.delivered.filter((id) => id === '2').length, 1);
    assert.equal(scenario.delivered.filter((id) => id === '3').length, 1);
    scenario.bridge.injectFrame('org1', msgFrame({ id: 4, conversation_id: 'c2' }));
    await flush();
    assert.equal(scenario.delivered.at(-1), '4');
    pending.resolve({ ok: false });
    await flush();
    await holdClock(t, 1000);
    assert.equal(scenario.delivered.filter((id) => id === '2').length, 2);
  });

  test(mode + ' queues recovery when the handler fails before the sweep ends', async (t) => {
    enableHoldClock(t);
    const { scenario, session, pending, later } = await prepareHeldInbox(t, {
      marked,
      deliver: async (message, attempts, gate) => {
        if (message.messageId === '3') return gate.promise;
        return { ok: message.messageId !== '2' || attempts >= 3 };
      },
    });
    assertHeldPosition(scenario, session, 1);
    const requests = scenario.requests.length;
    pending.resolve({ ok: false });
    await flush();
    assert.equal(scenario.requests.length, requests, 'original sweep is still delivering m3');
    later.resolve({ ok: true });
    await flush();
    await holdClock(t, 1000);
    assert.equal(scenario.requests.length, requests + 1);
    assertHeldPosition(scenario, session, 1);
    await holdClock(t, 2000);
    if (!marked) {
      assert.equal(scenario.requests.length, requests + 1);
      await reopenHeldInbox(t, scenario);
    }
    assert.equal(scenario.requests.length, requests + 2);
    assert.equal(scenario.delivered.filter((id) => id === '2').length, 3);
    assert.equal(session.sync_seq, 3);
  });

  for (const close of ['stop', 'disconnect', 'fatal close']) {
    test(mode + ' cancels pending recovery on ' + close, async (t) => {
      enableHoldClock(t);
      const { scenario, session, pending } = await prepareHeldInbox(t, { marked });
      assertHeldPosition(scenario, session, 1);
      if (close === 'stop') await scenario.bridge.stop();
      else scenario.sockets.at(-1).emit('close', close === 'disconnect' ? 1006 : 4007, Buffer.alloc(0));
      const requests = scenario.requests.length;
      const acks = scenario.acks.length;
      pending.resolve({ ok: false });
      await flush();
      await holdClock(t, 3000);
      assert.equal(scenario.requests.length, requests);
      assert.equal(scenario.acks.length, acks);
    });
  }
}

test('marked inbox recovers a realtime failure by gap check while its cursor is zero', async (t) => {
  enableHoldClock(t);
  let attempts = 0;
  const session = { inbox_started: true };
  const events = [];
  const scenario = inboxScenario({
    storage: heldInboxStorage(), events, session,
    deliver: async (message) => ({ ok: message.messageId !== '1' || ++attempts > 1 }),
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.requests, [0]);
  events.push(...inboxEvents(2, true));
  scenario.bridge.injectFrame('org1', msgFrame({ id: 1 }));
  await flush();
  scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
  await flush();
  assertHeldPosition(scenario, session, 0);
  await holdClock(t, 20_000);
  assert.deepEqual(scenario.requests, [0, 0]);
  assert.deepEqual(scenario.delivered, ['1', '2', '1']);
  assert.equal(session.sync_seq, 2);
  assert.equal(Math.max(...scenario.acks), 2);
});

test('ordinary catch-up releases a full sweep and gap checks drain the remainder', async (t) => {
  enableHoldClock(t);
  const { scenario, session, pending } = await prepareHeldInbox(t, { marked: false, count: 2050 });
  assert.equal(session.sync_seq, 2001);
  assert.equal(Math.max(...scenario.acks), 2001);
  assert.equal(scenario.delivered.length, 2000);
  await holdClock(t, 20_000);
  assert.equal(session.sync_seq, 2051);
  assert.equal(new Set(scenario.delivered).size, 2050);
  assert.equal(scenario.delivered.length, 2050);
  pending.resolve({ ok: false });
  await flush();
});

test('ordinary catch-up waits for a new gap after releasing a full sweep and the original succeeds', async (t) => {
  enableHoldClock(t);
  const { scenario, session, pending } = await prepareHeldInbox(t, { marked: false, count: 2050 });
  assert.equal(session.sync_seq, 2001);
  assert.equal(Math.max(...scenario.acks), 2001);
  const count = scenario.requests.length;
  pending.resolve({ ok: true });
  await flush();
  await holdClock(t, 20_000);
  assert.equal(scenario.requests.length, count);
  scenario.bridge.injectFrame('org1', msgFrame({ id: 2052 }));
  await flush();
  await holdClock(t, 20_000);
  assert.equal(scenario.delivered.length, 2051);
  assert.equal(new Set(scenario.delivered).size, 2051);
});

test('marked first catch-up holds a full sweep through a ledger gap check', async (t) => {
  enableHoldClock(t);
  const { scenario, session, pending } = await prepareHeldInbox(t, { marked: true, count: 2050 });
  assert.equal(scenario.delivered.length, 2000);
  const count = scenario.requests.length;
  await holdClock(t, 20_000);
  assert.equal(scenario.requests.length, count);
  assertHeldPosition(scenario, session, 1);
  pending.resolve({ ok: false });
  await flush();
  await holdClock(t, 1000);
  assert.equal(session.sync_seq, 2051);
  assert.equal(Math.max(...scenario.acks), 2051);
  assert.equal(scenario.delivered.filter((id) => id === '2').length, 2);
  assert.equal(new Set(scenario.delivered).size, 2051);
  assert.equal(scenario.delivered.length, 2052);
});

for (const trigger of ['gap check', 'reconnect']) {
  test('durable live lookup failure recovers the full message once after ' + trigger, async (t) => {
    enableHoldClock(t);
    const events = [];
    const recoveredTexts = [];
    let lookups = 0;
    const scenario = inboxScenario({
      session: { sync_seq: 1 }, events, storage: heldInboxStorage(),
      lookup: async (seq) => {
        if (seq === 2 && ++lookups === 1) {
          throw Object.assign(new Error('temporarily unavailable'), { status: 503 });
        }
      },
      deliver: async (message) => {
        if (message.messageId === '2') recoveredTexts.push(message.text);
        return { ok: true };
      },
    });
    await openInbox(t, scenario);
    scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
    await flush();
    assert.equal(lookups, 1);
    assert.deepEqual(scenario.delivered, []);

    if (trigger === 'gap check') {
      events.push(...inboxEvents(3, true));
      scenario.bridge.injectFrame('org1', msgFrame({ id: 3 }));
      await flush();
      await holdClock(t, 20_000);
      assert.deepEqual(scenario.delivered, ['3', '2']);
    } else {
      events.push(...inboxEvents(2, true));
      await reopenHeldInbox(t, scenario);
      assert.deepEqual(scenario.delivered, ['2']);
    }
    assert.deepEqual(recoveredTexts, ['hello']);
  });
}

test('non-durable live lookup failure still delivers immediately', async (t) => {
  let lookups = 0;
  const scenario = inboxScenario({
    session: { sync_seq: 1 }, storage: memoryStorage(), numericIds: true,
    lookup: async (seq) => {
      if (seq === 2 && ++lookups === 1) {
        throw Object.assign(new Error('temporarily unavailable'), { status: 503 });
      }
    },
  });
  await openInbox(t, scenario);
  scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
  await flush();
  assert.equal(lookups, 1);
  assert.deepEqual(scenario.delivered, ['2']);
});

test('durable ordinary catch-up advances past a failed detail lookup', async (t) => {
  const session = { sync_seq: 1 };
  let failedMessageLookups = 0;
  const laterTexts = [];
  const scenario = inboxScenario({
    session, events: inboxEvents(3, true), storage: heldInboxStorage(),
    lookup: async (seq) => {
      if (seq === 2 && ++failedMessageLookups === 1) {
        throw Object.assign(new Error('temporarily unavailable'), { status: 503 });
      }
    },
    deliver: async (message) => {
      if (message.messageId === '3') laterTexts.push(message.text);
      return { ok: true };
    },
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.requests, [1]);
  assert.equal(failedMessageLookups, 1);
  assert.deepEqual(laterTexts, ['hello']);
  assert.equal(session.sync_seq, 3);
  assert.deepEqual(scenario.acks, [3]);
});

for (const marked of [false, true]) {
  const mode = marked ? 'marked inbox' : 'saved position';
  test('gap recovery holds the cursor for a pending realtime delivery without disconnecting (' + mode + ')', async (t) => {
    enableHoldClock(t);
    const pending = deferredInboxDelivery();
    let attempts = 0;
    const cursor = marked ? 0 : 1;
    const session = marked ? { inbox_started: true } : { sync_seq: cursor };
    const events = [];
    const scenario = inboxScenario({
      storage: heldInboxStorage(), events, session,
      deliver: async (message) => message.messageId === '2' && ++attempts === 1
        ? pending.promise : { ok: true },
    });
    await openInbox(t, scenario);
    events.push(...inboxEvents(3, true));
    scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
    scenario.bridge.injectFrame('org1', msgFrame({ id: 3 }));
    await flush();
    await holdClock(t, 20_000);
    assert.deepEqual(scenario.requests, [cursor, cursor]);
    assertHeldPosition(scenario, session, 1);
    pending.resolve({ ok: false });
    await flush();
    assert.deepEqual(scenario.delivered, marked ? ['2', '3', '1', '2'] : ['2', '3', '2']);
    assert.equal(session.sync_seq, 3);
  });
}

for (const kind of ['default', 'memory', 'file']) {
  test('ordinary reconnect preserves legacy cursors and acknowledgments with ' + kind + ' storage', async (t) => {
    enableHoldClock(t);
    const directory = kind === 'file' ? await mkdtemp(join(tmpdir(), 'inbox-legacy-')) : null;
    const storage = kind === 'default' ? undefined : directory ? inboxFileStorage(directory) : memoryStorage();
    const session = { sync_seq: 1 };
    const events = [];
    const pending = deferredInboxDelivery();
    const repeated = deferredInboxDelivery();
    let attempts = 0;
    const scenario = inboxScenario({ storage, events, session, numericIds: true, deliver: async (message) => {
      if (message.messageId !== '2') return { ok: true };
      return ++attempts === 1 ? pending.promise : repeated.promise;
    } });
    try {
      await openInbox(t, scenario);
      scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
      await flush();
      events.push(...inboxEvents(3, true));
      await reopenHeldInbox(t, scenario);
      assert.deepEqual(scenario.requests, [1, 1]);
      assertHeldPosition(scenario, session, 1);
      assert.deepEqual(scenario.delivered, ['2', '2']);
      repeated.resolve({ ok: true });
      await flush();
      assert.deepEqual(scenario.acks, [1, 3]);
      assert.deepEqual(scenario.delivered, ['2', '2', '3']);
      assert.equal(session.sync_seq, 3);
      pending.resolve({ ok: true });
      await flush();
      await scenario.bridge.stop();
      const restarted = inboxScenario({ storage, session, events, numericIds: true });
      await openInbox(t, restarted);
      assert.deepEqual(restarted.requests, [3]);
      assert.deepEqual(restarted.acks, [3]);
      assert.deepEqual(restarted.delivered, []);
      await restarted.bridge.stop();
    } finally {
      await scenario.bridge.stop();
      if (directory) await rm(directory, { recursive: true });
    }
  });
}

test('held inbox crash fixture', { skip: !process.env.TEST_HELD_INBOX_DIRECTORY }, async (t) => {
  enableHoldClock(t);
  const directory = process.env.TEST_HELD_INBOX_DIRECTORY;
  const mode = process.env.TEST_HELD_INBOX_MODE;
  const count = mode === 'large' ? 1901 : mode === 'released' ? 2050 : 2;
  const marked = mode === 'marked';
  const storage = heldInboxStorage(inboxFileStorage(directory));
  // Finish each file write inside the virtual timer callback. Advancing the
  // clock alone cannot guarantee a real asynchronous filesystem write finished.
  storage.set = async (key, value) => { writeFileSync(join(directory, key), value); };
  const { scenario, session } = await prepareHeldInbox(t, {
    marked, count, storage, gapOnly: mode === 'gap',
  });
  if (mode === 'gap') {
    scenario.bridge.injectFrame('org1', msgFrame({ id: 3 }));
    await flush();
    await holdClock(t, 20_000);
    assert.deepEqual(scenario.requests, [1, 1]);
  }
  assert.equal(scenario.delivered.length, count + Number(marked) -
    (mode === 'released' ? 50 : 0));
  if (mode === 'released') {
    assert.equal(session.sync_seq, 2001);
    assert.equal(Math.max(...scenario.acks), 2001);
    await holdClock(t, 20_000);
    assert.equal(session.sync_seq, 2051);
    assert.equal(scenario.delivered.length, 2050);
    assert.equal(new Set(scenario.delivered).size, 2050);
  } else {
    assertHeldPosition(scenario, session, 1);
  }
  const file = 'inbox-org1.json';
  if (mode === 'before-write') {
    assert.deepEqual(JSON.parse(await storage.get(file)), { acked_seq: 1, received: [] });
  } else {
    await holdClock(t, 1000);
    const ledger = JSON.parse(await storage.get(file));
    assert.equal(ledger.acked_seq, 1);
    assert.equal(ledger.received.length, count - 1);
    assert.equal(ledger.received.at(-1), count + 1);
  }
  await storage.set('session.json', JSON.stringify(session));
  process.kill(process.pid, 'SIGKILL');
});

for (const [mode, count, replay] of [
  ['ordinary', 2, ['2']],
  ['marked', 2, ['2']],
  ['large', 1901, ['2']],
  ['released', 2050, []],
  ['before-write', 2, ['2', '3']],
  ['gap', 2, ['2']],
]) {
  test('held inbox restart after process kill: ' + mode, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'held-inbox-'));
    let restarted;
    try {
      const child = spawnSync(process.execPath, [
        '--test-name-pattern=^held inbox crash fixture$', fileURLToPath(import.meta.url),
      ], {
        env: {
          ...process.env, TEST_HELD_INBOX_DIRECTORY: directory, TEST_HELD_INBOX_MODE: mode,
        },
        encoding: 'utf8', timeout: 10000,
      });
      assert.equal(child.signal, 'SIGKILL', child.stdout + child.stderr);
      const storage = heldInboxStorage(inboxFileStorage(directory));
      const session = JSON.parse(await storage.get('session.json'));
      restarted = inboxScenario({ storage, session, events: inboxEvents(count + 1, true) });
      await openInbox(t, restarted);
      assert.deepEqual(restarted.delivered, replay);
      assert.equal(session.sync_seq, count + 1);
    } finally {
      await restarted?.bridge.stop();
      await rm(directory, { recursive: true });
    }
  });
}

test('marked inbox without durable storage skips a gap sweep at cursor zero', async (t) => {
  enableHoldClock(t);
  const pending = deferredInboxDelivery();
  const session = { inbox_started: true };
  const events = [];
  let attempts = 0;
  let gapChecks = 0;
  const scenario = inboxScenario({
    session, events, numericIds: true,
    logger: {
      ...quietLogger,
      info: (_org, line) => {
        if (line?.includes('inbox-ledger: gap persisted')) gapChecks += 1;
      },
    },
    deliver: async (message) => message.messageId === '1' && ++attempts === 1
      ? pending.promise : { ok: true },
  });
  await openInbox(t, scenario);
  events.push(...inboxEvents(2, true));
  scenario.bridge.injectFrame('org1', msgFrame({ id: 1 }));
  scenario.bridge.injectFrame('org1', msgFrame({ id: 2 }));
  await flush();
  await holdClock(t, 20_000);
  assert.equal(gapChecks, 1);
  assert.deepEqual(scenario.requests, [0]);
  assert.deepEqual(scenario.delivered, ['1', '2']);
  assert.equal(session.sync_seq, undefined);
  assert.deepEqual(scenario.acks, []);
  pending.resolve({ ok: false });
  await flush();
  await reopenHeldInbox(t, scenario);
  assert.deepEqual(scenario.requests, [0, 0]);
  assert.deepEqual(scenario.delivered, ['1', '2', '1']);
  assert.equal(session.sync_seq, 2);
});

test('first catch-up retries a failed sync request on the same connection', async (t) => {
  enableHoldClock(t);
  let syncCalls = 0;
  const session = { inbox_started: true };
  const scenario = inboxScenario({
    session, events: inboxEvents(1, true), numericIds: true,
    sync: () => {
      if (++syncCalls === 1) {
        throw Object.assign(new Error('temporarily unavailable'), { status: 503 });
      }
    },
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.requests, [0]);
  assert.deepEqual(scenario.delivered, []);
  assert.deepEqual(scenario.acks, []);
  await holdClock(t, 1000);
  assert.equal(scenario.sockets.length, 1);
  assert.deepEqual(scenario.requests, [0, 0]);
  assert.deepEqual(scenario.delivered, ['1']);
  assert.deepEqual(scenario.acks, [1]);
  assert.equal(session.sync_seq, 1);
});

test('durable reconnect catches up after an earlier sweep finishes', async (t) => {
  enableHoldClock(t);
  const pending = deferredInboxDelivery();
  const session = { sync_seq: 1 };
  const events = inboxEvents(3, true);
  const missed = events.pop();
  const scenario = inboxScenario({
    session, events, storage: heldInboxStorage(),
    deliver: async (message) => message.messageId === '2' ? pending.promise : { ok: true },
  });
  await openInbox(t, scenario);
  assert.deepEqual(scenario.requests, [1]);
  assert.deepEqual(scenario.delivered, ['2']);
  events.push(missed);
  await reopenHeldInbox(t, scenario);
  assert.equal(scenario.sockets.length, 2);
  assert.deepEqual(scenario.requests, [1]);
  assert.deepEqual(scenario.delivered, ['2']);
  pending.resolve({ ok: true });
  await flush();
  assert.deepEqual(scenario.requests, [1, 1]);
  assert.deepEqual(scenario.delivered, ['2', '3']);
  assert.deepEqual(scenario.acks, [3]);
  assert.equal(session.sync_seq, 3);
});

test('owner lookup retries before opening a marked inbox', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const org = baseOrg({ owner: {}, access: { dmPolicy: 'owner' } });
  const scenario = inboxScenario({
    org, session: { inbox_started: true }, events: inboxEvents(2),
  });
  t.after(() => scenario.bridge.stop());
  const http = scenario.bridge.http;
  const get = http.getForOrg.bind(http);
  let ready = false;
  http.getForOrg = async (orgId, path) => {
    if (path.endsWith('/members/self1')) {
      if (!ready) throw new Error('Member service unavailable');
      return { member_id: 'self1', owner_member_id: 'u1' };
    }
    const response = await get(orgId, path);
    return path.endsWith('/messages/m1') ? { ...response, sender_id: 'u2' } : response;
  };

  await scenario.bridge.start();
  await flush();
  assert.equal(scenario.sockets.length, 0);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(scenario.sockets.length, 0);
  ready = true;
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(scenario.sockets.length, 1);
  assert.equal(org.owner.member_id, 'u1');
  scenario.sockets[0].emit('open');
  await flush();
  assert.deepEqual(scenario.delivered, ['m2']);
});

test('owner lookup permits an established owner and an empty platform owner', async (t) => {
  const { http } = makeHttp([]);
  const existing = baseOrg();
  const empty = baseOrg({ org_id: 'org2', owner: {}, access: { dmPolicy: 'owner' } });
  http.getForOrg = async (orgId, path) => {
    assert.equal(orgId, 'org2');
    assert.match(path, /\/members\/self1$/);
    return { member_id: 'self1' };
  };
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [existing, empty], inbound: { deliver: async () => ({ ok: true }) },
  });
  t.after(() => bridge.stop());
  await bridge.start();
  await flush();
  assert.equal(sockets.length, 2);
  assert.equal(existing.owner.member_id, 'owner1');
  assert.equal(empty.owner.member_id, undefined);
});

for (const nameSync of [undefined, async () => ({ nameReady: true, displayName: 'Bot' })]) {
  test('owner lookup precedes URL selection with ' + (nameSync ? 'name-only sync' : 'no name sync'), async (t) => {
    const { http } = makeHttp([]);
    const org = baseOrg({ owner: {} });
    http.getForOrg = async () => ({ member_id: 'self1', owner_member_id: 'platform-owner' });
    const owners = [];
    const { bridge, sockets } = makeBridge({
      http, orgConfigs: [org], inbound: { deliver: async () => ({ ok: true }) },
      callbacks: { syncSelf: nameSync },
      ws: nameSync ? {
        urlProvider: async (config) => {
          owners.push(config.owner.member_id);
          return 'wss://test/ws';
        },
      } : { urlProvider: null },
    });
    if (!nameSync) bridge.tokenManager = {
      getAccessToken: async () => 'token',
      getWsTicket: async () => { owners.push(org.owner.member_id); return 'ticket'; },
    };
    t.after(() => bridge.stop());
    await bridge.start();
    await flush();
    assert.equal(sockets.length, 1);
    assert.deepEqual(owners, ['platform-owner']);
  });
}

test('owner lookup resolves missing member IDs within each organization', async (t) => {
  const { http } = makeHttp([]);
  const first = baseOrg({ owner: {}, self: { display_name: 'Bot' } });
  const second = baseOrg({ org_id: 'org2', owner: {}, self: { display_name: 'Bot' } });
  http.getForOrg = async (orgId, path) => {
    if (orgId === 'org2') throw new Error('Member service unavailable');
    if (path.endsWith('/me')) return { member_id: 'self1' };
    assert.match(path, /\/members\/self1$/);
    return { member_id: 'self1', owner_member_id: 'org1-owner' };
  };
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [first, second], inbound: { deliver: async () => ({ ok: true }) },
  });
  t.after(() => bridge.stop());
  await bridge.start();
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(first.owner.member_id, 'org1-owner');
  assert.equal(second.owner.member_id, undefined);
});

test('owner lookup waits when the current member ID is missing', async (t) => {
  const { http } = makeHttp([
    { match: (url) => url.endsWith('/me'), data: {} },
  ]);
  const org = baseOrg({ owner: {}, self: { display_name: 'Bot' } });
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [org], inbound: { deliver: async () => ({ ok: true }) },
  });
  t.after(() => bridge.stop());
  await bridge.start();
  await flush();
  assert.equal(sockets.length, 0);
  assert.equal(org.owner.member_id, undefined);
});

for (const record of ['text', {}, { member_id: 'another-member' }]) {
  test('owner lookup waits for a matching member record', async (t) => {
    const { http } = makeHttp([]);
    const org = baseOrg({ owner: {} });
    http.getForOrg = async () => record;
    const { bridge, sockets } = makeBridge({
      http, orgConfigs: [org], inbound: { deliver: async () => ({ ok: true }) },
    });
    t.after(() => bridge.stop());
    await bridge.start();
    await flush();
    assert.equal(sockets.length, 0);
    assert.equal(org.owner.member_id, undefined);
  });
}

for (const phase of ['pending lookup', 'scheduled retry']) {
  test('owner lookup stops during ' + phase, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { http } = makeHttp([]);
    const org = baseOrg({ owner: {} });
    const pending = deferredInboxDelivery();
    let ready = false;
    http.getForOrg = async () => ready
      ? { member_id: 'self1', owner_member_id: 'platform-owner' }
      : pending.promise;
    const { bridge, sockets } = makeBridge({
      http, orgConfigs: [org], inbound: { deliver: async () => ({ ok: true }) },
    });
    t.after(() => bridge.stop());
    await bridge.start();
    await flush();
    if (phase === 'scheduled retry') {
      t.mock.timers.tick(9_999);
      await flush();
      assert.equal(sockets.length, 0);
      t.mock.timers.tick(1);
      await flush();
    }
    await bridge.stop();
    ready = true;
    pending.resolve({ member_id: 'self1', owner_member_id: 'platform-owner' });
    await flush();
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(sockets.length, 0);
    assert.equal(org.owner.member_id, undefined);
  });
}

test('owner lookup retries after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { http } = makeHttp([]);
  const org = baseOrg({ owner: {} });
  let ready = false;
  http.getForOrg = async () => ready
    ? { member_id: 'self1', owner_member_id: 'platform-owner' }
    : new Promise(() => {});
  const { bridge, sockets } = makeBridge({
    http, orgConfigs: [org], inbound: { deliver: async () => ({ ok: true }) },
  });
  t.after(() => bridge.stop());
  await bridge.start();
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(sockets.length, 0);
  ready = true;
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(org.owner.member_id, 'platform-owner');
});
