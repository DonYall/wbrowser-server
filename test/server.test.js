import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startBrowser } from '../src/browser.js';
import { isPublicAddress, resolvePublic, startEgress, webUrl } from '../src/egress.js';
import { parseRequest, PART_SIZE, replyFrames } from '../src/protocol.js';
import { incomingSelfText } from '../src/self-chat.js';
import { createService } from '../src/service.js';

const id = 'test_request_001';
const request = (command, key = id) => `WB1 Q ${key} ${JSON.stringify(command)}`;

function decode(frames, key = id) {
  const parts = frames.map((frame, index) => {
    const [version, type, requestId, part, total, codec, body] = frame.split(' ');
    assert.deepEqual([version, type, requestId, +part, +total], ['WB1', 'R', key, index + 1, frames.length]);
    assert.ok(body.length <= PART_SIZE);
    return { codec, body };
  });
  const raw = Buffer.from(parts.map(part => part.body).join(''), 'base64url');
  return JSON.parse(parts[0].codec === 'g' ? gunzipSync(raw) : raw);
}

test('WB1 parses only bounded requests with the expected fields', () => {
  const command = { op: 'fill', target: 1, view: 'abcdefghijkl', value: 'hello' };
  assert.deepEqual(parseRequest(request(command)).command, command);
  assert.equal(parseRequest(request({ ...command, extra: 1 })).error.error.code, 'invalid_request');
  assert.equal(parseRequest(request({ op: 'open' })).error.error.code, 'invalid_request');
  assert.equal(parseRequest(request({ ...command, value: '…'.repeat(2000) })), null);
  assert.equal(parseRequest('WB1 R test_request_001 1 1 j e30'), null);
});

test('WB1 clips an oversized model and preserves the retained controls', () => {
  const blocks = Array.from({ length: 60 }, (_, i) => ({
    id: i + 1, kind: 'button', text: randomBytes(360).toString('base64url'),
  }));
  const frames = replyFrames(id, { ok: true, view: 'abcdefghijkl', page: { blocks } }, 2);
  const decoded = decode(frames);
  assert.equal(frames.length, 2);
  assert.equal(decoded.page.clipped, true);
  assert.ok(decoded.page.blocks.length > 0 && decoded.page.blocks.length < blocks.length);
  assert.deepEqual(decoded.page.blocks, blocks.slice(0, decoded.page.blocks.length));
});

test('only fresh, live messages sent by the linked account to itself reach the service', () => {
  const now = 1_800_000_000_000;
  const text = request({ op: 'read' });
  const item = (remoteJid, overrides = {}) => ({
    messageTimestamp: now / 1000,
    message: { ephemeralMessage: { message: { extendedTextMessage: { text } } } },
    key: { fromMe: true, remoteJid }, ...overrides,
  });
  const messages = [item('123:2@s.whatsapp.net'), item('456:9@lid'), item('999@s.whatsapp.net'),
    item('123@g.us'), item('123@s.whatsapp.net', { messageTimestamp: now / 1000 - 601 }),
    item('123@s.whatsapp.net', { key: { fromMe: false, remoteJid: '123@s.whatsapp.net' } })];
  const identities = ['123:1@s.whatsapp.net', '456@lid'];
  assert.deepEqual(incomingSelfText({ type: 'notify', messages }, identities, now), [
    { jid: '123@s.whatsapp.net', text }, { jid: '456@lid', text },
  ]);
  assert.deepEqual(incomingSelfText({ type: 'append', messages }, identities, now), []);
});

test('the service serializes commands and retries delivery without repeating actions', async () => {
  const seen = [];
  const service = createService(async ({ op }) => {
    seen.push(op);
    return { ok: true, op };
  });
  const delivered = [];
  const broken = { online: () => true, send: async () => { throw new Error('delivery interrupted'); } };
  const good = { online: () => true, send: async frame => { delivered.push(frame); } };
  const read = request({ op: 'read' });
  const reload = request({ op: 'reload' }, 'test_request_002');
  assert.equal(service.submit(read, broken), true);
  assert.equal(service.submit(read, good), false);
  assert.equal(service.submit(reload, good), true);
  await service.idle();
  assert.equal(service.submit(request({ op: 'reset' }), good), false);
  assert.equal(service.submit(read, good), true);
  await service.idle();
  assert.deepEqual(seen, ['read', 'reload']);
  assert.equal(decode(delivered.slice(0, 1), 'test_request_002').op, 'reload');
  assert.equal(decode(delivered.slice(1)).op, 'read');
});

test('queued work from a disconnected socket is not executed', async () => {
  const seen = [];
  const service = createService(async command => { seen.push(command.op); return { ok: true }; });
  let connected = true;
  const transport = { online: () => connected, send: async () => {} };
  const text = request({ op: 'read' });
  assert.equal(service.submit(text, transport), true);
  connected = false;
  await service.idle();
  assert.deepEqual(seen, []);
  connected = true;
  assert.equal(service.submit(text, transport), true);
  await service.idle();
  assert.deepEqual(seen, ['read']);
});

test('egress permits only public URLs and rejects mixed DNS results', async () => {
  assert.equal(webUrl('https://example.com:443/test').href, 'https://example.com/test');
  for (const url of ['file:///tmp/page', 'https://name@example.com', 'https://example.com:8443',
    'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/']) assert.throws(() => webUrl(url));
  assert.equal(isPublicAddress('2606:4700::1'), true);
  assert.equal(isPublicAddress('fe80::1'), false);
  const records = [{ address: '93.184.216.34', family: 4 }];
  assert.deepEqual(await resolvePublic('example.com', async (host, options) => {
    assert.equal(host, 'example.com.');
    assert.deepEqual(options, { all: true });
    return records;
  }), records);
  await assert.rejects(resolvePublic('example.com', async () => [...records, { address: '10.0.0.1', family: 4 }]),
    /Non-public DNS result/);
});

test('the loopback proxy rejects both HTTP forwarding and CONNECT to non-public targets', async () => {
  const proxy = await startEgress();
  try {
    const response = (method, path) => new Promise((resolve, reject) => {
      const options = new URL(proxy.url);
      http.request({ hostname: options.hostname, port: options.port, method, path, agent: false })
        .on('error', reject)
        .on('response', res => { res.resume(); resolve(res.statusCode); })
        .on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); }).end();
    });
    assert.equal(await response('GET', 'http://127.0.0.1/'), 403);
    assert.equal(await response('CONNECT', '127.0.0.1:443'), 403);
  } finally {
    await proxy.close();
  }
});

test('browser reuses one session, targets exact controls, and rejects obsolete views', async () => {
  const calls = [];
  const handle = value => ({
    dispose: async () => {}, jsonValue: async () => value, asElement: () => value,
    getProperty: async name => handle(value[name]),
  });
  const element = { evaluate: async () => true, fill: async value => { calls.push(['fill', value]); } };
  let url = 'about:blank';
  const page = Object.assign(new EventEmitter(), {
    url: () => url, isClosed: () => false, mainFrame: () => page,
    goto: async target => { url = target; page.emit('framenavigated', page); },
    evaluateHandle: async () => handle({ model: { blocks: [{ kind: 'input', id: 1 }] }, elements: [element] }),
  });
  const context = Object.assign(new EventEmitter(), {
    newPage: async () => { url = 'about:blank'; return page; }, close: async () => { calls.push(['close']); },
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, route: async () => {}, routeWebSocket: async () => {},
  });
  const browser = await startBrowser({ launch: async options => {
    assert.equal(options.chromiumSandbox, true);
    assert.equal(options.proxy.bypass, '<-loopback>');
    return { newContext: async () => context, close: async () => {} };
  } }, 'http://127.0.0.1:4444');
  try {
    await assert.rejects(browser.run({ op: 'open', url: 'file:///var/page' }), { code: 'blocked_url' });
    const opened = await browser.run({ op: 'open', url: 'https://example.com' });
    assert.equal(opened.page.url, 'https://example.com/');
    const fill = { op: 'fill', view: opened.view, target: 1, value: 'query' };
    const updated = await browser.run(fill);
    await assert.rejects(browser.run(fill), { code: 'stale_view' });
    page.emit('framenavigated', page);
    await assert.rejects(browser.run({ ...fill, view: updated.view }), { code: 'stale_view' });
    assert.equal((await browser.run({ op: 'reset' })).page.url, 'about:blank');
    assert.deepEqual(calls, [['fill', 'query'], ['close']]);
  } finally {
    await browser.close();
  }
});
