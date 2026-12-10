'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const doses = require('../doses');
const { createDb } = require('./helpers');

// 2026-12-07 is a Monday. IST = UTC+5:30.
const ist = (day, time) => new Date(`2026-12-${String(day).padStart(2, '0')}T${time}:00+05:30`);
const reminder = (extra = {}) => ({
  id: 1, user_id: 1, medicine_id: 1, time: '09:00', days_of_week: '1,2,3,4,5,6,7',
  is_active: true, created_at: ist(1, '00:00'), medicine: { name: 'Amlodipine', dosage: '5 mg' }, ...extra
});
const quiet = { log() {}, error() {} };

test('next time is today, then tomorrow', () => {
  assert.deepEqual(doses.nextOccurrence(reminder(), ist(7, '08:00')), ist(7, '09:00'));
  assert.deepEqual(doses.nextOccurrence(reminder(), ist(7, '09:00')), ist(8, '09:00'));
});

test('days of week are honoured, using the India calendar day', () => {
  const monWed = reminder({ days_of_week: '1,3', time: '00:15' });
  assert.deepEqual(doses.nextOccurrence(monWed, ist(7, '01:00')), ist(9, '00:15'));
  assert.deepEqual(doses.lastOccurrence(monWed, ist(8, '12:00')), ist(7, '00:15'));
});

test('medicine start and end dates limit the schedule', () => {
  const r = reminder({ medicine: { name: 'X', start_date: '2026-12-08', end_date: '2026-12-08' } });
  const found = doses.occurrences(r, ist(6, '00:00').getTime(), ist(12, '00:00').getTime());
  assert.deepEqual(found, [ist(8, '09:00')]);
});

test('phone plan: call, wait for an online pendant, then give up', () => {
  const r = reminder();
  const plan = (time, extra = {}) => doses.planCall({ reminder: r, now: ist(7, time), ...extra }).action;
  const online = time => ({ device: { last_seen_at: ist(7, time), phone_delay_minutes: 15 } });
  assert.equal(plan('09:00'), 'call');
  assert.equal(plan('09:05', online('09:05')), 'wait');
  assert.equal(plan('09:15', online('09:15')), 'call');
  assert.equal(plan('09:05', online('08:00')), 'call');
  assert.equal(plan('10:01'), 'missed');
  const taken = [{ reminder_id: 1, due_at: ist(7, '09:00'), status: 'taken' }];
  assert.equal(plan('09:05', { events: taken }), 'roll');
});

test('pendant "missed" still lets the phone call', () => {
  const events = [{ reminder_id: 1, due_at: ist(7, '09:00'), status: 'missed' }];
  assert.equal(doses.planCall({ reminder: reminder(), events, now: ist(7, '09:16') }).action, 'call');
});

test('record dose: advances the reminder and never downgrades "taken"', async () => {
  const db = createDb();
  db.reminder.rows.push(reminder({ call_status: 'pending', next_call_at: ist(7, '09:00') }));
  const base = { reminder: reminder(), due: ist(7, '09:00') };
  await doses.recordDose(db, { ...base, status: 'snoozed', source: 'phone', snoozeMinutes: 30, now: ist(7, '09:01') });
  assert.deepEqual(db.reminder.rows[0].next_call_at, ist(7, '09:31'));
  await doses.recordDose(db, { ...base, status: 'taken', source: 'pendant', now: ist(7, '09:02') });
  assert.deepEqual(db.reminder.rows[0].next_call_at, ist(8, '09:00'));
  assert.equal(db.reminder.rows[0].call_status, 'pending');
  const after = await doses.recordDose(db, { ...base, status: 'missed', source: 'system', now: ist(7, '10:30') });
  assert.equal(after.status, 'taken');
  assert.equal(db.doseEvent.rows.length, 1);
});

test('snoozing before the dose is due does not ring early', async () => {
  const db = createDb();
  db.reminder.rows.push(reminder());
  await doses.recordDose(db, {
    reminder: reminder(), due: ist(7, '09:00'), status: 'snoozed', source: 'voice', now: ist(7, '08:35')
  });
  assert.deepEqual(db.reminder.rows[0].next_call_at, ist(7, '09:00'));
});

test('pendant schedule skips finished doses and applies snooze', () => {
  const list = doses.pendantSchedule([reminder()], [
    { reminder_id: 1, due_at: ist(7, '09:00'), status: 'snoozed', snooze_until: ist(7, '09:20') }
  ], ist(7, '09:05'));
  assert.deepEqual(list.map(d => d.at), [ist(7, '09:20'), ist(8, '09:00')]);
  const done = doses.pendantSchedule([reminder()],
    [{ reminder_id: 1, due_at: ist(7, '09:00'), status: 'taken' }], ist(7, '09:05'));
  assert.deepEqual(done.map(d => d.due), [ist(8, '09:00')]);
});

test('"I took my medicine" picks the latest due dose, all medicines at that time', () => {
  const list = [reminder(), reminder({ id: 2, medicine_id: 2 }), reminder({ id: 3, time: '07:30' })];
  const found = doses.currentDoses(list, [], ist(7, '09:10'));
  assert.deepEqual(found.map(d => d.reminder.id), [1, 2]);
  assert.equal(doses.currentDoses(list, [], ist(7, '13:00')).length, 0);
});

test('spoken reminder uses the instruction for that dose', () => {
  const med = { name: 'Metformin', dosage: '500 mg', instructions: 'नाश्ते के बाद | खाने के बाद' };
  const list = [reminder({ id: 1, time: '09:00', medicine: med }), reminder({ id: 2, time: '21:00', medicine: med })];
  assert.match(doses.spokenReminder('Kamla', list[1], list), /खाने के बाद/);
  assert.doesNotMatch(doses.spokenReminder('Kamla', list[1], list), /नाश्ते/);
});

test('scheduler: calls once, retries in 5 minutes, then rolls to the next day', async () => {
  const db = createDb();
  db.user.rows.push({ id: 1, name: 'Kamla', phone: '+919800000001' });
  db.medicine.rows.push({ id: 1, name: 'Amlodipine' });
  db.reminder.rows.push(reminder({ medicine: undefined, call_status: 'pending', next_call_at: ist(7, '09:00') }));
  const calls = [];
  const twilioClient = { calls: { create: async c => (calls.push(c), { sid: 'x' }) } };
  const run = time => doses.runCallScheduler({
    prisma: db, twilioClient, baseUrl: 'https://h', now: ist(7, time), log: quiet
  });
  await run('09:00');
  await run('09:01');
  assert.equal(calls.length, 1);
  await run('09:05');
  assert.equal(calls.length, 2);
  await run('10:05');
  assert.equal(calls.length, 2);
  assert.equal(db.doseEvent.rows[0].status, 'missed');
  assert.deepEqual(db.reminder.rows[0].next_call_at, ist(8, '09:00'));
});

test('scheduler does not ring on a day that is not selected', async () => {
  const db = createDb();
  db.user.rows.push({ id: 1, phone: '+919800000001' });
  db.medicine.rows.push({ id: 1, name: 'A' });
  db.reminder.rows.push(reminder({ days_of_week: '3', medicine: undefined, call_status: 'pending', next_call_at: ist(7, '09:00') }));
  let calls = 0;
  const twilioClient = { calls: { create: async () => (calls++, {}) } };
  await doses.runCallScheduler({ prisma: db, twilioClient, now: ist(7, '09:00'), log: quiet });
  assert.equal(calls, 0);
  assert.deepEqual(db.reminder.rows[0].next_call_at, ist(9, '09:00'));
});

test('reminders stuck from the old version are re-enabled', async () => {
  const db = createDb();
  db.reminder.rows.push(reminder({ call_status: 'taken' }), reminder({ id: 2, call_status: 'skipped' }));
  await doses.repairStuckReminders(db);
  assert.deepEqual(db.reminder.rows.map(r => r.call_status), ['pending', 'pending']);
});
