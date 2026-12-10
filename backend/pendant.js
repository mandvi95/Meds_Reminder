'use strict';
// Care pendant API: device endpoints (/api/device/*) and web app endpoints (/api/pendant/*).

const crypto = require('crypto');
const doses = require('./doses');

const { MIN, DAY } = doses;
const CRITICAL = ['sos', 'fall', 'voice_help'];
const NOTIFY = [...CRITICAL, 'vitals_abnormal', 'dose_missed', 'low_battery'];
const DOSE_STATUS = {
  dose_taken: 'taken', dose_skipped: 'skipped', dose_snoozed: 'snoozed', dose_missed: 'missed'
};
const EVENT_TYPES = [...NOTIFY, 'vitals', 'dose_taken', 'dose_skipped', 'dose_snoozed'];
const REPEAT_QUIET = { vitals_abnormal: 30 * MIN, low_battery: 6 * 60 * MIN };
const COMMANDS = ['locate', 'speak', 'check_pulse'];
const SEEN_TEXT = 'आपके परिवार ने आपकी सूचना देख ली है।';

const EVENT_LABEL = {
  sos: 'SOS button pressed', fall: 'Possible fall detected', voice_help: 'Asked for help by voice',
  vitals_abnormal: 'Unusual pulse or oxygen reading', dose_missed: 'Medicine not confirmed',
  low_battery: 'Pendant battery is low', dose_taken: 'Medicine taken', dose_skipped: 'Medicine skipped',
  dose_snoozed: 'Medicine reminder snoozed'
};

const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');

function integer(value, min, max) {
  const n = Number(value);
  return value !== null && value !== '' && Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : null;
}

const fail = (status, message) => Object.assign(new Error(message), { status });

function istClock(date) {
  const d = new Date(date.getTime() + 330 * MIN);
  const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// Fixed-window counter kept in memory.
function createLimiter(clock) {
  const windows = new Map();
  return (key, max, windowMs) => {
    const now = clock().getTime();
    let w = windows.get(key);
    if (!w || now - w.start >= windowMs) windows.set(key, w = { start: now, count: 0 });
    return ++w.count <= max;
  };
}

function alertMessage({ type, user, occurredAt, now, bpm, spo2, detail }) {
  const name = user.name || 'The wearer';
  const readings = [bpm ? `Pulse ${bpm}` : '', spo2 ? `SpO2 about ${spo2}%` : ''].filter(Boolean).join(', ');
  const lateMinutes = Math.round((now - occurredAt) / MIN);
  const text = [
    `DoseMed ${CRITICAL.includes(type) ? 'EMERGENCY' : 'notice'}: ${name} - ${EVENT_LABEL[type]}`,
    `at ${istClock(occurredAt)} IST.`,
    detail ? `${detail}.` : '',
    readings ? `${readings}.` : '',
    lateMinutes >= 3 ? `Delivered ${lateMinutes} min late.` : '',
    CRITICAL.includes(type) ? `Contact them now${user.phone ? ' on ' + user.phone : ''}.` : ''
  ].filter(Boolean).join(' ');
  const what = {
    sos: 'मदद का बटन दबाया है', fall: 'के गिरने की आशंका है', voice_help: 'ने आवाज़ से मदद माँगी है'
  }[type];
  const speech = what
    ? `ध्यान दीजिए। यह डोज़ मेड से आपातकालीन सूचना है। ${name} जी ${what}। कृपया तुरंत उनसे संपर्क कीजिए।`
    : text;
  return { text, speech };
}

function registerPendant(app, {
  express, prisma, authMiddleware, resolveTargetUserId, createActivityLog,
  notifier, ai, clock = () => new Date(), log = console
}) {
  const limit = createLimiter(clock);
  const inFlight = new Set();
  const speechCache = new Map();

  const wrap = handler => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) log.error('[Pendant]', req.path, err.message);
      res.status(status).json({ error: status >= 500 ? 'Server error' : err.message });
    }
  };

  const deviceAuth = async (req, res, next) => {
    try {
      const token = String(req.headers.authorization || '').replace(/^Bearer /i, '');
      if (token.length < 32) return res.status(401).json({ error: 'Unauthorized' });
      const device = await prisma.pendantDevice.findUnique({
        where: { token_hash: hashToken(token) },
        include: { user: true }
      });
      if (!device) return res.status(401).json({ error: 'Unknown pendant' });
      req.device = device;
      next();
    } catch (err) {
      log.error('[Pendant auth]', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  };

  async function loadSchedule(userId, now) {
    const [reminders, events] = await Promise.all([
      prisma.reminder.findMany({ where: { user_id: userId }, include: { medicine: true } }),
      prisma.doseEvent.findMany({ where: { user_id: userId, due_at: { gte: new Date(now.getTime() - 2 * DAY) } } })
    ]);
    return { reminders, events };
  }

  async function speech(text) {
    const key = crypto.createHash('sha1').update(text).digest('hex');
    const cached = speechCache.get(key);
    if (cached) return cached;
    const pcm = await ai.speak(text);
    speechCache.set(key, pcm);
    if (speechCache.size > 60) speechCache.delete(speechCache.keys().next().value);
    return pcm;
  }

  const sendPcm = (res, pcm) => {
    res.set('X-Care-Rate', '16000');
    res.type('application/octet-stream').send(pcm);
  };

  // ─── DEVICE ENDPOINTS ───

  app.post('/api/device/sync', deviceAuth, wrap(async (req, res) => {
    const now = clock();
    const body = req.body || {};
    const health = body.health || {};
    const flag = v => (typeof v === 'boolean' ? v : null);
    const volts = Number(body.battery_volts);
    const device = req.device;

    await prisma.pendantDevice.update({
      where: { id: device.id },
      data: {
        last_seen_at: now,
        offline_notified_at: null,
        battery_percent: integer(body.battery_percent, 0, 100),
        battery_volts: volts > 2 && volts < 5 ? volts : null,
        wifi_rssi: integer(body.rssi, -127, 0),
        firmware: String(body.firmware || '').slice(0, 32) || null,
        imu_ok: flag(health.imu),
        pulse_ok: flag(health.pulse),
        mic_ok: flag(health.mic),
        wake_ok: flag(health.wake)
      }
    });

    const done = (Array.isArray(body.done_commands) ? body.done_commands : [])
      .map(Number).filter(Number.isInteger).slice(0, 20);
    if (done.length) {
      await prisma.pendantCommand.updateMany({
        where: { device_id: device.id, id: { in: done } },
        data: { done_at: now }
      });
    }
    const commands = await prisma.pendantCommand.findMany({
      where: { device_id: device.id, done_at: null, created_at: { gte: new Date(now.getTime() - 10 * MIN) } },
      orderBy: { id: 'asc' },
      take: 3
    });

    const { reminders, events } = await loadSchedule(device.user_id, now);
    const wearer = String(device.user.name || '').trim().split(/\s+/)[0];
    const seconds = d => Math.floor(d.getTime() / 1000);

    res.json({
      server_time: seconds(now),
      name: wearer,
      config: {
        hr_low: device.hr_low, hr_high: device.hr_high,
        spo2_low: device.spo2_low, fall_detect: device.fall_detect
      },
      doses: doses.pendantSchedule(reminders, events, now).map(d => ({
        rid: d.reminder.id,
        due: seconds(d.due),
        at: seconds(d.at),
        med: String(d.reminder.medicine?.name || 'Medicine').slice(0, 40),
        text: doses.spokenReminder(wearer, d.reminder, reminders)
      })),
      commands: commands.map(c => ({ id: c.id, type: c.type, text: c.text || '' }))
    });
  }));

  app.post('/api/device/events', deviceAuth, wrap(async (req, res) => {
    const now = clock();
    const body = req.body || {};
    const device = req.device;
    const type = String(body.type || '');
    const uid = String(body.uid || '');
    if (!EVENT_TYPES.includes(type)) throw fail(400, 'Unknown event type');
    if (!/^[\w-]{1,64}$/.test(uid)) throw fail(400, 'Invalid event id');

    const bpm = integer(body.bpm, 25, 240);
    const spo2 = integer(body.spo2, 50, 100);
    const occurredAt = new Date(now.getTime() - (integer(body.age_s, 0, 7 * 86400) || 0) * 1000);

    if (type === 'vitals') {
      if (!bpm) throw fail(400, 'Pulse reading missing');
      if (!limit(`vitals:${device.id}`, 30, 60 * MIN)) return res.json({ ok: true, done: true, notified: 0 });
      await prisma.pendantVital.create({
        data: { user_id: device.user_id, device_id: device.id, bpm, spo2, measured_at: occurredAt }
      });
      return res.json({ ok: true, done: true, notified: 0 });
    }

    const key = `${device.id}:${uid}`;
    if (inFlight.has(key)) return res.json({ ok: true, done: false, notified: 0 });
    inFlight.add(key);
    try {
      const where = { device_id_uid: { device_id: device.id, uid } };
      let event = await prisma.pendantEvent.findUnique({ where });
      if (event && (event.notified > 0 || !NOTIFY.includes(event.type))) {
        return res.json({ ok: true, done: true, notified: event.notified });
      }

      if (!event) {
        // Alerts are never refused; routine events are rate limited.
        if (!CRITICAL.includes(type) && !limit(`events:${device.id}`, 120, 60 * MIN)) {
          throw fail(429, 'Too many events');
        }
        let detail = null;
        let alreadyResolved = false;
        if (DOSE_STATUS[type]) {
          const reminder = await prisma.reminder.findFirst({
            where: { id: integer(body.rid, 1, 2147483647) || 0, user_id: device.user_id },
            include: { medicine: true }
          });
          const due = new Date((integer(body.due, 0, 4102444800) || 0) * 1000);
          if (!reminder || Math.abs(now - due) > 8 * DAY) {
            // The reminder was edited or deleted since the pendant last synced.
            return res.json({ ok: true, done: true, notified: 0, ignored: true });
          }
          const saved = await doses.recordDose(prisma, {
            reminder, due, status: DOSE_STATUS[type], source: 'pendant', now
          });
          alreadyResolved = type === 'dose_missed' && doses.RESOLVED.includes(saved.status);
          detail = `${reminder.medicine.name} (${istClock(due)} dose)`;
        }
        if (alreadyResolved) return res.json({ ok: true, done: true, notified: 0 });

        event = await prisma.pendantEvent.create({
          data: {
            user_id: device.user_id, device_id: device.id, uid, type, bpm, spo2,
            message: detail, occurred_at: occurredAt
          }
        });
        await createActivityLog({
          ownerUserId: device.user_id,
          actorUserId: device.user_id,
          action: `Pendant: ${EVENT_LABEL[type]}`,
          details: detail || (bpm ? `Pulse ${bpm}${spo2 ? ', SpO2 ' + spo2 + '%' : ''}` : 'From care pendant')
        });
      }

      if (!NOTIFY.includes(type)) return res.json({ ok: true, done: true, notified: 0 });

      if (REPEAT_QUIET[type]) {
        const recent = await prisma.pendantEvent.findFirst({
          where: {
            user_id: device.user_id, type, notified: { gt: 0 },
            created_at: { gte: new Date(now.getTime() - REPEAT_QUIET[type]) }
          }
        });
        if (recent) return res.json({ ok: true, done: true, notified: 0, throttled: true });
      }

      const message = alertMessage({
        type, user: device.user, occurredAt: event.occurred_at, now,
        bpm: event.bpm, spo2: event.spo2, detail: event.message
      });
      const result = await notifier.send({
        ownerId: device.user_id, device, ...message, call: CRITICAL.includes(type)
      });
      if (result.reached) {
        await prisma.pendantEvent.update({ where: { id: event.id }, data: { notified: result.reached } });
      }
      res.json({ ok: true, done: result.reached > 0, notified: result.reached, recipients: result.recipients });
    } finally {
      inFlight.delete(key);
    }
  }));

  const wavBody = express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '400kb' });

  app.post('/api/device/voice', deviceAuth, wavBody, wrap(async (req, res) => {
    const now = clock();
    const device = req.device;
    const wav = req.body;
    if (!Buffer.isBuffer(wav) || wav.length < 3244 || wav.length > 400000 ||
        wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
      throw fail(400, 'Expected a short WAV recording');
    }
    if (!ai.enabled) throw fail(503, 'AI is not configured');
    if (!limit(`voice-min:${device.id}`, 10, MIN) || !limit(`voice-day:${device.id}`, 250, DAY)) {
      throw fail(429, 'Too many voice requests');
    }

    const { reminders, events } = await loadSchedule(device.user_id, now);
    const vital = await prisma.pendantVital.findFirst({
      where: { user_id: device.user_id }, orderBy: { measured_at: 'desc' }
    });
    const today = doses.dosesToday(reminders, events, now)
      .map(d => `- ${istClock(d.due_at)} ${d.medicine_name} ${d.dosage}: ${d.status}`);
    const medicines = [...new Map(reminders.filter(r => r.medicine).map(r => [r.medicine_id, r.medicine])).values()]
      .map(m => `- ${m.name} ${m.dosage || ''}. ${m.instructions || ''}`);
    const open = doses.currentDoses(reminders, events, now);
    const context = [
      `Wearer: ${device.user.name}. Time now: ${doses.istDate(now.getTime())} ${istClock(now)} IST.`,
      `Medicines:\n${medicines.join('\n') || '- none recorded'}`,
      `Today's doses:\n${today.join('\n') || '- none scheduled'}`,
      `Dose waiting for confirmation: ${open.map(d => `${d.reminder.medicine?.name} at ${istClock(d.due)}`).join(', ') || 'none'}`,
      vital
        ? `Last pulse reading: ${vital.bpm} bpm${vital.spo2 ? `, SpO2 about ${vital.spo2}%` : ''}, ${Math.round((now - vital.measured_at) / MIN)} minutes ago (not a medical measurement).`
        : 'No pulse reading yet.'
    ].join('\n');

    let answer;
    try {
      answer = await ai.understand(wav, context);
    } catch (err) {
      log.error('[Pendant AI]', err.message);
      throw fail(502, 'AI service failed');
    }

    let { action, reply } = answer;
    const confirmed = [];
    if (action.startsWith('dose_')) {
      if (!open.length) {
        action = 'none';
        reply = 'अभी पुष्टि के लिए कोई दवा बाकी नहीं है।';
      }
      for (const { reminder, due } of open) {
        const status = action === 'dose_snooze' ? 'snoozed' : DOSE_STATUS[action];
        await doses.recordDose(prisma, { reminder, due, status, source: 'voice', now });
        await createActivityLog({
          ownerUserId: device.user_id, actorUserId: device.user_id,
          action: `Pendant voice: medicine ${status}`,
          details: `${reminder.medicine?.name} (${istClock(due)} dose)`
        });
        confirmed.push(`${reminder.id}:${Math.floor(due.getTime() / 1000)}`);
      }
    }

    res.set('X-Care-Action', action);
    if (confirmed.length) res.set('X-Care-Doses', confirmed.join(','));

    // An emergency answers at once; the pendant plays its own stored warning.
    let pcm = Buffer.alloc(0);
    if (action !== 'emergency' && action !== 'check_pulse' && reply) {
      try {
        pcm = await speech(reply);
      } catch (err) {
        log.error('[Pendant speech]', err.message);
        if (action === 'none') throw fail(502, 'Speech service failed');
      }
    }
    sendPcm(res, pcm);
  }));

  app.post('/api/device/audio', deviceAuth, wrap(async (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text || text.length > 300) throw fail(400, 'Text must be 1-300 characters');
    if (!ai.enabled) throw fail(503, 'AI is not configured');
    if (!limit(`audio:${req.device.id}`, 80, 60 * MIN)) throw fail(429, 'Too many speech requests');
    let pcm;
    try {
      pcm = await speech(text);
    } catch (err) {
      log.error('[Pendant speech]', err.message);
      throw fail(502, 'Speech service failed');
    }
    sendPcm(res, pcm);
  }));

  // ─── WEB APP ENDPOINTS ───

  const publicDevice = (d, now) => {
    if (!d) return null;
    const { token_hash, user, ...rest } = d;
    return { ...rest, online: Boolean(d.last_seen_at) && now - new Date(d.last_seen_at) < 2 * MIN };
  };

  const ownDevice = async userId => {
    const device = await prisma.pendantDevice.findUnique({ where: { user_id: userId } });
    if (!device) throw fail(404, 'No pendant is paired');
    return device;
  };

  app.get('/api/pendant', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    const now = clock();
    const device = await prisma.pendantDevice.findUnique({ where: { user_id: userId } });
    const [vitals, events, contacts, schedule] = await Promise.all([
      prisma.pendantVital.findMany({
        where: { user_id: userId, measured_at: { gte: new Date(now.getTime() - DAY) } },
        orderBy: { measured_at: 'desc' }, take: 300
      }),
      prisma.pendantEvent.findMany({ where: { user_id: userId }, orderBy: { created_at: 'desc' }, take: 40 }),
      notifier.familyContacts(userId),
      loadSchedule(userId, now)
    ]);
    res.json({
      device: publicDevice(device, now),
      vitals: vitals.reverse(),
      events: events.map(e => ({ ...e, label: EVENT_LABEL[e.type] || e.type, critical: CRITICAL.includes(e.type) })),
      doses_today: doses.dosesToday(schedule.reminders, schedule.events, now),
      contacts: contacts.map(c => ({ name: c.name, has_phone: Boolean(c.phone) })),
      services: { ...notifier.channels, ai: ai.enabled }
    });
  }));

  app.post('/api/pendant/pair', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    const token = crypto.randomBytes(24).toString('hex');
    const token_hash = hashToken(token);
    await prisma.pendantDevice.upsert({
      where: { user_id: userId },
      update: { token_hash, last_seen_at: null },
      create: { user_id: userId, token_hash }
    });
    await createActivityLog({
      ownerUserId: userId, actorUserId: req.user.id,
      action: 'Paired Pendant', details: 'A new pendant key was created'
    });
    res.json({ token });
  }));

  app.delete('/api/pendant', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    const device = await ownDevice(userId);
    await prisma.pendantDevice.delete({ where: { id: device.id } });
    await createActivityLog({
      ownerUserId: userId, actorUserId: req.user.id,
      action: 'Removed Pendant', details: 'Pendant unpaired'
    });
    res.json({ success: true });
  }));

  app.put('/api/pendant/settings', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    const device = await ownDevice(userId);
    const body = req.body || {};
    const data = {};
    const ranges = {
      hr_low: [30, 80], hr_high: [90, 200], spo2_low: [80, 95], phone_delay_minutes: [0, 45]
    };
    for (const [field, [min, max]] of Object.entries(ranges)) {
      if (body[field] === undefined) continue;
      const value = integer(body[field], min, max);
      if (value === null) throw fail(400, `${field} must be between ${min} and ${max}`);
      data[field] = value;
    }
    for (const field of ['fall_detect', 'offline_alert']) {
      if (typeof body[field] === 'boolean') data[field] = body[field];
    }
    if (typeof body.telegram_chat_ids === 'string') {
      const ids = body.telegram_chat_ids.replace(/\s/g, '');
      if (!/^(-?\d{5,20}(,-?\d{5,20}){0,4})?,?$/.test(ids)) {
        throw fail(400, 'Telegram chat IDs must be numbers separated by commas (5 at most)');
      }
      data.telegram_chat_ids = ids.replace(/,$/, '') || null;
    }
    const updated = await prisma.pendantDevice.update({ where: { id: device.id }, data });
    await createActivityLog({
      ownerUserId: userId, actorUserId: req.user.id,
      action: 'Updated Pendant Settings', details: Object.keys(data).join(', ') || 'No change'
    });
    res.json({ device: publicDevice(updated, clock()) });
  }));

  app.post('/api/pendant/command', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    const device = await ownDevice(userId);
    const type = String(req.body?.type || '');
    const text = String(req.body?.text || '').trim();
    if (!COMMANDS.includes(type)) throw fail(400, 'Unknown command');
    if (type === 'speak' && (!text || text.length > 200)) throw fail(400, 'Message must be 1-200 characters');
    if (!limit(`command:${userId}`, 20, 10 * MIN)) throw fail(429, 'Too many commands, wait a few minutes');
    const command = await prisma.pendantCommand.create({
      data: { device_id: device.id, type, text: type === 'speak' ? text : null }
    });
    res.json({ command, message: 'Sent. The pendant picks it up within about 30 seconds.' });
  }));

  app.post('/api/pendant/events/:id/ack', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    const id = integer(req.params.id, 1, 2147483647) || 0;
    const event = await prisma.pendantEvent.findFirst({ where: { id, user_id: userId } });
    if (!event) throw fail(404, 'Alert not found');
    if (!event.acknowledged_at) {
      await prisma.pendantEvent.update({
        where: { id },
        data: { acknowledged_at: clock(), acknowledged_by: req.user.id }
      });
      // Tell the wearer someone has seen it.
      const device = await prisma.pendantDevice.findUnique({ where: { user_id: userId } });
      if (device && CRITICAL.includes(event.type) && req.user.id !== userId) {
        await prisma.pendantCommand.create({ data: { device_id: device.id, type: 'speak', text: SEEN_TEXT } });
      }
    }
    res.json({ success: true });
  }));

  app.post('/api/pendant/notify-test', authMiddleware, wrap(async (req, res) => {
    const userId = await resolveTargetUserId(req);
    if (!limit(`test:${userId}`, 2, 10 * MIN)) throw fail(429, 'Wait 10 minutes before testing again');
    const owner = await prisma.user.findUnique({ where: { id: userId } });
    const device = await prisma.pendantDevice.findUnique({ where: { user_id: userId } });
    const result = await notifier.send({
      ownerId: userId, device,
      text: `DoseMed test message for ${owner.name}'s care pendant. No action needed.`
    });
    res.json(result);
  }));
}

/** Run every minute: optional "pendant offline" notice, and old-reading cleanup. */
async function pendantMaintenance({ prisma, notifier, now = new Date(), uptimeMs = process.uptime() * 1000 }) {
  await prisma.pendantVital.deleteMany({ where: { measured_at: { lt: new Date(now.getTime() - 30 * DAY) } } });
  // After a restart, give pendants time to reconnect before calling them offline.
  if (uptimeMs < 10 * MIN) return;
  const silent = await prisma.pendantDevice.findMany({
    where: {
      offline_alert: true,
      offline_notified_at: null,
      last_seen_at: { lt: new Date(now.getTime() - 30 * MIN) }
    },
    include: { user: true }
  });
  for (const device of silent) {
    const result = await notifier.send({
      ownerId: device.user_id, device,
      text: `DoseMed notice: ${device.user.name}'s care pendant has not connected since ${istClock(device.last_seen_at)} IST. Check its charge and Wi-Fi.`
    });
    if (result.reached) {
      await prisma.pendantDevice.update({ where: { id: device.id }, data: { offline_notified_at: now } });
    }
  }
}

module.exports = { registerPendant, pendantMaintenance, hashToken, alertMessage };
