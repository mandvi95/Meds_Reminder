'use strict';
// Medicine schedule rules shared by the phone-call scheduler, the IVR and the pendant.
// All reminder times are India Standard Time (UTC+05:30, no daylight saving).

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const IST = 330 * MIN;

const GIVE_UP_MS = 60 * MIN;          // stop ringing a dose this long after it (re)became due
const PENDANT_ONLINE_MS = 3 * MIN;    // pendant counts as online if seen this recently
const RESOLVED = ['taken', 'skipped'];

function parseTime(value) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

// "1,2,3" with 1 = Monday. Empty or unreadable means every day.
function parseDays(value) {
  const days = String(value || '').split(',').map(Number).filter(d => d >= 1 && d <= 7);
  return new Set(days.length ? days : [1, 2, 3, 4, 5, 6, 7]);
}

const istMidnight = ms => Math.floor((ms + IST) / DAY) * DAY - IST;
const istDate = ms => new Date(ms + IST).toISOString().slice(0, 10);
const istWeekday = ms => new Date(ms + IST).getUTCDay() || 7;

function inDateRange(medicine, ms) {
  const day = istDate(ms);
  const pick = v => (/^\d{4}-\d{2}-\d{2}/.exec(String(v || '')) || [])[0];
  const start = pick(medicine?.start_date);
  const end = pick(medicine?.end_date);
  return !(start && day < start) && !(end && day > end);
}

function occurrenceOn(reminder, midnight) {
  const t = parseTime(reminder.time);
  if (!t || !parseDays(reminder.days_of_week).has(istWeekday(midnight))) return null;
  const at = midnight + (t.hour * 60 + t.minute) * MIN;
  if (reminder.medicine && !inDateRange(reminder.medicine, at)) return null;
  return new Date(at);
}

function occurrences(reminder, fromMs, toMs) {
  const out = [];
  for (let day = istMidnight(fromMs); day <= toMs; day += DAY) {
    const occ = occurrenceOn(reminder, day);
    if (occ && occ.getTime() >= fromMs && occ.getTime() <= toMs) out.push(occ);
  }
  return out;
}

// Next scheduled time strictly after `after`, honouring days of week.
function nextOccurrence(reminder, after = new Date()) {
  const afterMs = new Date(after).getTime();
  for (let i = 0; i <= 8; i++) {
    const occ = occurrenceOn({ ...reminder, medicine: undefined }, istMidnight(afterMs) + i * DAY);
    if (occ && occ.getTime() > afterMs) return occ;
  }
  return null;
}

// Most recent scheduled time at or before `now` (within the last week).
function lastOccurrence(reminder, now = new Date()) {
  const nowMs = new Date(now).getTime();
  for (let i = 0; i <= 7; i++) {
    const occ = occurrenceOn(reminder, istMidnight(nowMs) - i * DAY);
    if (occ && occ.getTime() <= nowMs) return occ;
  }
  return null;
}

const findEvent = (events, reminderId, due) =>
  events.find(e => e.reminder_id === reminderId && new Date(e.due_at).getTime() === due.getTime());

/**
 * What the phone-call scheduler should do with a reminder whose next_call_at has passed.
 *   call   - ring the wearer
 *   wait   - leave it (snoozed, or the pendant is still reminding)
 *   missed - nobody confirmed it in time: record it and move to the next day
 *   roll   - nothing to do for this occurrence: move to the next day
 */
function planCall({ reminder, events = [], device = null, now = new Date() }) {
  const nowMs = now.getTime();
  const due = lastOccurrence(reminder, now);
  if (!due) return { action: 'roll', due: null };

  const event = findEvent(events, reminder.id, due);
  if (event && RESOLVED.includes(event.status)) return { action: 'roll', due };

  const snoozeUntil = event?.snooze_until ? new Date(event.snooze_until).getTime() : 0;
  const startMs = Math.max(due.getTime(), snoozeUntil);
  if (nowMs - startMs > GIVE_UP_MS) {
    const existedThen = !reminder.created_at || new Date(reminder.created_at) <= due;
    return { action: !event && existedThen ? 'missed' : 'roll', due };
  }
  if (snoozeUntil > nowMs) return { action: 'wait', due };

  const online = device?.last_seen_at && nowMs - new Date(device.last_seen_at).getTime() < PENDANT_ONLINE_MS;
  const delayMs = (device?.phone_delay_minutes ?? 15) * MIN;
  if (online && nowMs - startMs < delayMs) return { action: 'wait', due };
  return { action: 'call', due };
}

/** Store what happened to one dose and move the reminder's next call time. */
async function recordDose(prisma, { reminder, due, status, source, snoozeMinutes = 10, now = new Date() }) {
  const where = { reminder_id_due_at: { reminder_id: reminder.id, due_at: due } };
  const existing = await prisma.doseEvent.findUnique({ where });
  // A confirmed dose is never downgraded; "taken" may correct an earlier "skipped".
  if (existing && RESOLVED.includes(existing.status) && status !== 'taken') return existing;

  const snooze_until = status === 'snoozed' ? new Date(now.getTime() + snoozeMinutes * MIN) : null;
  const data = { status, source, snooze_until };
  const saved = await prisma.doseEvent.upsert({
    where,
    update: data,
    create: {
      ...data,
      user_id: reminder.user_id,
      reminder_id: reminder.id,
      due_at: due,
      medicine_name: reminder.medicine?.name || 'Medicine'
    }
  });

  let next_call_at = null;
  if (RESOLVED.includes(status)) next_call_at = nextOccurrence(reminder, new Date(Math.max(now, due)));
  if (status === 'snoozed') next_call_at = new Date(Math.max(snooze_until, due)); // never before it is due
  if (next_call_at) {
    await prisma.reminder.updateMany({
      where: { id: reminder.id },
      data: { next_call_at, call_status: 'pending' }
    });
  }
  return saved;
}

/** Unconfirmed doses around now: what "I took my medicine" refers to. */
function currentDoses(reminders, events, now = new Date()) {
  const nowMs = now.getTime();
  const open = [];
  for (const reminder of reminders) {
    if (reminder.is_active === false) continue;
    for (const due of occurrences(reminder, nowMs - 120 * MIN, nowMs + 30 * MIN)) {
      const event = findEvent(events, reminder.id, due);
      if (!event || !RESOLVED.includes(event.status)) open.push({ reminder, due });
    }
  }
  if (!open.length) return [];
  const past = open.filter(d => d.due.getTime() <= nowMs);
  const chosen = past.length
    ? Math.max(...past.map(d => d.due.getTime()))
    : Math.min(...open.map(d => d.due.getTime()));
  return open.filter(d => d.due.getTime() === chosen);
}

/** Hindi sentence the pendant speaks for one reminder. */
function spokenReminder(wearerName, reminder, allReminders) {
  const med = reminder.medicine || {};
  const siblings = allReminders
    .filter(r => r.medicine_id === reminder.medicine_id)
    .sort((a, b) => String(a.time).localeCompare(String(b.time)));
  const index = Math.max(0, siblings.findIndex(r => r.id === reminder.id));
  const parts = String(med.instructions || '').split(' | ');
  const instruction = (parts[index] || parts[0] || '').trim();
  const text = [
    `${wearerName ? wearerName + ' जी, ' : ''}दवा लेने का समय हो गया है।`,
    `${med.name || 'आपकी दवा'}${med.dosage ? ', ' + med.dosage : ''}।`,
    instruction ? `${instruction}।` : '',
    'दवा लेने के बाद लाल बटन एक बार दबाइए।'
  ].filter(Boolean).join(' ');
  return text.slice(0, 300);
}

/** Doses the pendant should ring for: the last hour (late start) to 36 hours ahead. */
function pendantSchedule(reminders, events, now = new Date(), limit = 16) {
  const nowMs = now.getTime();
  const out = [];
  for (const reminder of reminders) {
    if (reminder.is_active === false) continue;
    for (const due of occurrences(reminder, nowMs - GIVE_UP_MS, nowMs + 36 * 60 * MIN)) {
      const event = findEvent(events, reminder.id, due);
      if (event && [...RESOLVED, 'missed'].includes(event.status)) continue;
      const snooze = event?.snooze_until ? new Date(event.snooze_until) : null;
      out.push({ reminder, due, at: snooze && snooze > due ? snooze : due });
    }
  }
  return out.sort((a, b) => a.at - b.at || a.reminder.id - b.reminder.id).slice(0, limit);
}

/** Every dose scheduled today (IST) with its status, for the web page. */
function dosesToday(reminders, events, now = new Date()) {
  const start = istMidnight(now.getTime());
  const out = [];
  for (const reminder of reminders) {
    if (reminder.is_active === false) continue;
    for (const due of occurrences(reminder, start, start + DAY - 1)) {
      const event = findEvent(events, reminder.id, due);
      out.push({
        reminder_id: reminder.id,
        medicine_name: reminder.medicine?.name || 'Medicine',
        dosage: reminder.medicine?.dosage || '',
        due_at: due,
        status: event?.status || (due <= now ? 'unconfirmed' : 'upcoming'),
        source: event?.source || null
      });
    }
  }
  return out.sort((a, b) => a.due_at - b.due_at);
}

/** One pass of the phone-call scheduler (run every minute). */
async function runCallScheduler({ prisma, twilioClient, twilioPhone, baseUrl, now = new Date(), log = console }) {
  const reminders = await prisma.reminder.findMany({
    where: { is_active: true, call_status: 'pending', next_call_at: { lte: now } },
    include: { user: true, medicine: true }
  });

  for (const reminder of reminders) {
    try {
      // The pendant tables are optional: if they are missing (database not updated yet) or fail,
      // the phone call must still go out, so fall back to "no history, no pendant".
      let events = [];
      let device = null;
      try {
        events = await prisma.doseEvent.findMany({
          where: { reminder_id: reminder.id, due_at: { gte: new Date(now.getTime() - 8 * DAY) } }
        });
        device = await prisma.pendantDevice.findUnique({ where: { user_id: reminder.user_id } });
      } catch (err) {
        log.error(`[Scheduler] Pendant tables unavailable, calling anyway (run "npm run build" / prisma db push): ${err.message}`);
        events = [];
        device = null;
      }
      const plan = planCall({ reminder, events, device, now });

      if (plan.action === 'wait') continue;
      if (plan.action === 'missed' || plan.action === 'roll') {
        if (plan.action === 'missed') {
          try {
            await recordDose(prisma, { reminder, due: plan.due, status: 'missed', source: 'system', now });
          } catch (err) {
            log.error(`[Scheduler] Could not record missed dose: ${err.message}`);
          }
        }
        await prisma.reminder.updateMany({
          where: { id: reminder.id },
          data: { next_call_at: nextOccurrence(reminder, now) }
        });
        continue;
      }

      if (!reminder.user.phone) continue;
      if (twilioClient) {
        const call = await twilioClient.calls.create({
          url: `${baseUrl}/api/ivr/voice?ReminderId=${reminder.id}`,
          to: reminder.user.phone,
          from: twilioPhone
        });
        log.log(`[Twilio] Reminder ${reminder.id} call initiated: ${call.sid}`);
      } else {
        log.log(`[CRON Mock] Would call for Reminder ID ${reminder.id}`);
      }
      // Ring again in 5 minutes if nobody answers.
      await prisma.reminder.updateMany({
        where: { id: reminder.id },
        data: { next_call_at: new Date(now.getTime() + 5 * MIN) }
      });
    } catch (err) {
      log.error(`[Scheduler] Reminder ${reminder.id}:`, err.message);
    }
  }
}

/** Older versions left answered reminders stuck as "taken"/"skipped", so they never rang again. */
function repairStuckReminders(prisma) {
  return prisma.reminder.updateMany({
    where: { call_status: { in: ['taken', 'skipped'] } },
    data: { call_status: 'pending' }
  });
}

module.exports = {
  MIN, DAY, RESOLVED, istMidnight, istDate, inDateRange, occurrences, nextOccurrence, lastOccurrence,
  planCall, recordDose, currentDoses, spokenReminder, pendantSchedule, dosesToday,
  runCallScheduler, repairStuckReminders
};
