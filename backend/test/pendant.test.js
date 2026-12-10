'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerPendant, pendantMaintenance } = require('../pendant');
const { createNotifier, normalizePhone } = require('../notify');
const { createAi, looksLikeEmergency, parseAnswer, toPcm16k } = require('../ai');
const { createDb, createApp, express } = require('./helpers');

const quiet = { log() {}, error() {} };
const NOW = new Date('2026-12-07T09:05:00+05:30');
const DUE = new Date('2026-12-07T09:00:00+05:30');

async function setup() {
  let time = NOW;
  const clock = () => time;
  const db = createDb(clock);
  await db.user.create({ data: { id: 1, name: 'Kamla Devi', phone: '+919800000001' } });
  await db.user.create({ data: { id: 2, name: 'Ravi', phone: '98000 00002' } });
  await db.user.create({ data: { id: 3, name: 'Stranger', phone: '+919800000003' } });
  await db.familyMember.create({ data: { owner_id: 1, member_id: 2, role: 'support' } });
  await db.medicine.create({ data: { id: 10, user_id: 1, name: 'Amlodipine', dosage: '5 mg' } });
  await db.reminder.create({ data: {
    id: 20, user_id: 1, medicine_id: 10, time: '09:00', days_of_week: '1,2,3,4,5,6,7',
    next_call_at: DUE, created_at: new Date('2026-12-01T00:00:00Z')
  } });

  const sent = { sms: [], calls: [] };
  const state = { phoneDown: false, answer: null, contexts: [], speechDown: false };
  const twilioClient = {
    messages: { create: async m => { if (state.phoneDown) throw new Error('down'); sent.sms.push(m); } },
    calls: { create: async c => { if (state.phoneDown) throw new Error('down'); sent.calls.push(c); } }
  };
  const notifier = createNotifier({ prisma: db, twilioClient, twilioPhone: '+10000000000', telegramToken: '', log: quiet });
  const ai = {
    enabled: true,
    understand: async (wav, context) => (state.contexts.push(context), state.answer),
    speak: async () => { if (state.speechDown) throw new Error('tts'); return Buffer.alloc(3200, 1); }
  };
  const app = createApp();
  const authMiddleware = (req, res, next) => {
    const id = Number(req.headers['x-test-user']);
    if (!id) return res.status(401).json({});
    req.user = { id };
    next();
  };
  const resolveTargetUserId = async req => {
    const owner = Number(req.body?.owner_id ?? req.query?.owner_id) || req.user.id;
    if (owner === req.user.id) return owner;
    if (await db.familyMember.findFirst({ where: { owner_id: owner, member_id: req.user.id, role: 'support' } })) return owner;
    throw Object.assign(new Error('Not authorized'), { status: 403 });
  };
  registerPendant(app, {
    express, prisma: db, authMiddleware, resolveTargetUserId,
    createActivityLog: async a => db.activityLog.create({ data: a }),
    notifier, ai, clock, log: quiet
  });
  const server = await app.listen();
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, { user, token, body, raw, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(user ? { 'x-test-user': String(user) } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': raw ? 'audio/wav' : 'application/json',
        ...headers
      },
      body: raw || (body ? JSON.stringify(body) : undefined)
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    const isJson = String(res.headers.get('content-type')).includes('json');
    return { status: res.status, headers: res.headers, data: isJson ? JSON.parse(buffer) : buffer };
  };
  const pair = async () => (await call('POST', '/api/pendant/pair', { user: 1, body: {} })).data.token;
  return { db, call, pair, sent, state, notifier, close: () => server.close(), at: t => { time = t; } };
}

const wav = () => {
  const b = Buffer.alloc(8000);
  b.write('RIFF', 0); b.write('WAVE', 8);
  return b;
};

test('pairing stores only a hash, and bad keys are rejected', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.notEqual(s.db.pendantDevice.rows[0].token_hash, token);
  assert.equal((await s.call('POST', '/api/device/sync', { token: 'a'.repeat(48), body: {} })).status, 401);
  assert.equal((await s.call('POST', '/api/device/sync', { body: {} })).status, 401);
  const newToken = await s.pair();
  assert.equal((await s.call('POST', '/api/device/sync', { token, body: {} })).status, 401);
  assert.equal((await s.call('POST', '/api/device/sync', { token: newToken, body: {} })).status, 200);
});

test('only the wearer or a support member can manage the pendant', async t => {
  const s = await setup(); t.after(s.close);
  assert.equal((await s.call('GET', '/api/pendant?owner_id=1', { user: 3 })).status, 403);
  assert.equal((await s.call('POST', '/api/pendant/pair', { user: 2, body: { owner_id: 1 } })).status, 200);
  const view = await s.call('GET', '/api/pendant?owner_id=1', { user: 2 });
  assert.equal(view.status, 200);
  assert.equal(view.data.device.token_hash, undefined);
  assert.deepEqual(view.data.contacts, [{ name: 'Ravi', has_phone: true }]);
});

test('sync records status and returns the schedule and commands', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  await s.call('POST', '/api/pendant/command', { user: 1, body: { type: 'speak', text: 'चाय पी लीजिए' } });
  const first = await s.call('POST', '/api/device/sync', {
    token, body: { battery_percent: 82, rssi: -55, health: { imu: true, pulse: false, mic: true, wake: true } }
  });
  assert.equal(first.data.name, 'Kamla');
  assert.equal(first.data.doses[0].rid, 20);
  assert.equal(first.data.doses[0].due, DUE.getTime() / 1000);
  assert.equal(first.data.commands[0].type, 'speak');
  assert.equal(s.db.pendantDevice.rows[0].pulse_ok, false);
  assert.equal(s.db.pendantDevice.rows[0].battery_percent, 82);
  const second = await s.call('POST', '/api/device/sync', { token, body: { done_commands: [first.data.commands[0].id] } });
  assert.equal(second.data.commands.length, 0);
});

test('SOS texts and calls the family once, even if the pendant retries', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  const body = { uid: 'abc-1', type: 'sos', age_s: 0, bpm: 88, spo2: 97 };
  const first = await s.call('POST', '/api/device/events', { token, body });
  assert.deepEqual([first.data.done, first.data.notified], [true, 1]);
  await s.call('POST', '/api/device/events', { token, body });
  assert.equal(s.sent.sms.length, 1);
  assert.equal(s.sent.calls.length, 1);
  assert.equal(s.sent.sms[0].to, '+919800000002');
  assert.match(s.sent.sms[0].body, /EMERGENCY.*Kamla Devi.*SOS.*Pulse 88/s);
  assert.match(s.sent.calls[0].twiml, /<Response>.*hi-IN/s);
});

test('a failed alert is not reported as sent and is retried', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  s.state.phoneDown = true;
  const body = { uid: 'f1', type: 'fall' };
  const failed = await s.call('POST', '/api/device/events', { token, body });
  assert.deepEqual([failed.data.done, failed.data.notified], [false, 0]);
  s.state.phoneDown = false;
  const retried = await s.call('POST', '/api/device/events', { token, body });
  assert.deepEqual([retried.data.done, retried.data.notified], [true, 1]);
  assert.equal(s.db.pendantEvent.rows.length, 1);
});

test('with no family contact the pendant is told nobody was reached', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  await s.db.familyMember.deleteMany({ where: { owner_id: 1 } });
  const res = await s.call('POST', '/api/device/events', { token, body: { uid: 'n1', type: 'sos' } });
  assert.deepEqual([res.data.done, res.data.recipients], [false, 0]);
});

test('vitals are stored; repeated abnormal readings are not repeated to family', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  await s.call('POST', '/api/device/events', { token, body: { uid: 'v1', type: 'vitals', bpm: 76, spo2: 98 } });
  assert.equal(s.db.pendantVital.rows[0].bpm, 76);
  for (const uid of ['a1', 'a2']) {
    await s.call('POST', '/api/device/events', { token, body: { uid, type: 'vitals_abnormal', bpm: 150 } });
  }
  assert.equal(s.sent.sms.length, 1);
  assert.equal(s.sent.calls.length, 0);
});

test('button press marks a dose taken and shows on the web page', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  const body = { uid: 'd1', type: 'dose_taken', rid: 20, due: DUE.getTime() / 1000 };
  assert.equal((await s.call('POST', '/api/device/events', { token, body })).data.done, true);
  const view = await s.call('GET', '/api/pendant', { user: 1 });
  assert.equal(view.data.doses_today[0].status, 'taken');
  assert.equal(s.sent.sms.length, 0);
  const missed = await s.call('POST', '/api/device/events', { token, body: { ...body, uid: 'd2', type: 'dose_missed' } });
  assert.equal(missed.data.done, true);
  assert.equal(s.sent.sms.length, 0);
});

test('a dose for another account is ignored', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  const res = await s.call('POST', '/api/device/events', {
    token, body: { uid: 'x1', type: 'dose_taken', rid: 999, due: DUE.getTime() / 1000 }
  });
  assert.equal(res.data.ignored, true);
  assert.equal(s.db.doseEvent.rows.length, 0);
});

test('voice: confirming a medicine records it and returns speech', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  s.state.answer = { transcript: 'मैंने दवा ले ली', action: 'dose_taken', reply: 'बहुत अच्छा।' };
  const res = await s.call('POST', '/api/device/voice', { token, raw: wav() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-care-action'), 'dose_taken');
  assert.equal(res.headers.get('x-care-doses'), `20:${DUE.getTime() / 1000}`);
  assert.equal(res.data.length, 3200);
  assert.equal(s.db.doseEvent.rows[0].source, 'voice');
  assert.match(s.state.contexts[0], /Amlodipine/);
});

test('voice: emergency answers without waiting for speech', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  s.state.speechDown = true;
  s.state.answer = { transcript: 'बचाओ', action: 'emergency', reply: 'घबराइए नहीं' };
  const res = await s.call('POST', '/api/device/voice', { token, raw: wav() });
  assert.equal(res.headers.get('x-care-action'), 'emergency');
  assert.equal(res.data.length, 0);
});

test('voice: bad audio is rejected', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  assert.equal((await s.call('POST', '/api/device/voice', { token, raw: Buffer.alloc(100) })).status, 400);
});

test('acknowledging an alert tells the wearer', async t => {
  const s = await setup(); t.after(s.close);
  const token = await s.pair();
  await s.call('POST', '/api/device/events', { token, body: { uid: 's1', type: 'sos' } });
  const id = s.db.pendantEvent.rows[0].id;
  assert.equal((await s.call('POST', `/api/pendant/events/${id}/ack`, { user: 3, body: {} })).status, 404);
  await s.call('POST', `/api/pendant/events/${id}/ack`, { user: 2, body: { owner_id: 1 } });
  const sync = await s.call('POST', '/api/device/sync', { token, body: {} });
  assert.match(sync.data.commands[0].text, /परिवार/);
});

test('settings are validated', async t => {
  const s = await setup(); t.after(s.close);
  await s.pair();
  const put = body => s.call('PUT', '/api/pendant/settings', { user: 1, body });
  assert.equal((await put({ hr_low: 5 })).status, 400);
  assert.equal((await put({ telegram_chat_ids: 'abc' })).status, 400);
  assert.equal((await put({ hr_high: 120, telegram_chat_ids: '123456, -100987654', user_id: 3 })).status, 200);
  assert.equal(s.db.pendantDevice.rows[0].telegram_chat_ids, '123456,-100987654');
  assert.equal(s.db.pendantDevice.rows[0].user_id, 1);
});

test('offline notice is sent once, only when switched on', async t => {
  const s = await setup(); t.after(s.close);
  await s.pair();
  const later = new Date(NOW.getTime() + 3600000);
  await s.db.pendantDevice.updateMany({ where: { user_id: 1 }, data: { last_seen_at: NOW } });
  const run = () => pendantMaintenance({ prisma: s.db, notifier: s.notifier, now: later, uptimeMs: 3600000 });
  await run();
  assert.equal(s.sent.sms.length, 0);
  await s.db.pendantDevice.updateMany({ where: { user_id: 1 }, data: { offline_alert: true } });
  await run();
  await run();
  assert.equal(s.sent.sms.length, 1);
});

test('phone numbers are normalised', () => {
  assert.equal(normalizePhone('98765 43210'), '+919876543210');
  assert.equal(normalizePhone('09876543210'), '+919876543210');
  assert.equal(normalizePhone('+1 (415) 555-0100'), '+14155550100');
  assert.equal(normalizePhone('12345'), null);
});

test('emergency phrases are caught without false alarms on ordinary talk', () => {
  for (const s of ['बचाओ', 'मेरे सीने में बहुत दर्द है', 'मुझे सांस नहीं आ रही', 'मैं गिर गई', 'help me']) {
    assert.equal(looksLikeEmergency(s), true, s);
  }
  for (const s of ['मेरा चश्मा गिर गया', 'दवा याद दिलाओ', 'आज मौसम कैसा है']) {
    assert.equal(looksLikeEmergency(s), false, s);
  }
  assert.equal(parseAnswer('```json\n{"transcript":"बचाओ","action":"none","reply":"x"}\n```').action, 'emergency');
  assert.equal(parseAnswer('{"transcript":"hi","action":"launch","reply":"x"}').action, 'none');
});

test('speech audio is converted to 16 kHz', () => {
  const pcm = Buffer.alloc(4800);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(4836, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(4800, 40);
  assert.equal(toPcm16k(Buffer.concat([header, pcm])).length, 3200);
  assert.equal(toPcm16k(pcm, 'audio/L16;rate=24000').length, 3200);
  assert.equal(toPcm16k(pcm, 'audio/l16').length, 4800);
});

test('AI client retries without the format setting if the model rejects it', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return { ok: false, status: 400, json: async () => ({}) };
    const text = '{"transcript":"नमस्ते","action":"none","reply":"नमस्ते जी"}';
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) };
  };
  const out = await createAi({ apiKey: 'k', fetchImpl }).understand(Buffer.from('x'), 'ctx');
  assert.equal(out.reply, 'नमस्ते जी');
  assert.equal(bodies[1].generationConfig.responseFormat, undefined);
});
