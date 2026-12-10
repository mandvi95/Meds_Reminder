'use strict';
// Sends pendant alerts to the wearer's family circle: SMS, phone call and (optionally) Telegram.

// Indian numbers saved without a country code get +91.
function normalizePhone(value) {
  const raw = String(value || '').replace(/[^\d+]/g, '');
  if (/^\+\d{8,15}$/.test(raw)) return raw;
  if (/^\d{10}$/.test(raw)) return '+91' + raw;
  if (/^0\d{10}$/.test(raw)) return '+91' + raw.slice(1);
  if (/^91\d{10}$/.test(raw)) return '+' + raw;
  return null;
}

const xml = s => String(s).replace(/[<>&'"]/g, c => `&#${c.charCodeAt(0)};`);

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), ms);
  promise.then(
    v => { clearTimeout(timer); resolve(v); },
    e => { clearTimeout(timer); reject(e); }
  );
});

function createNotifier({
  prisma,
  twilioClient = null,
  twilioPhone,
  telegramToken = process.env.TELEGRAM_BOT_TOKEN,
  fetchImpl = (...args) => fetch(...args),
  log = console
}) {
  async function familyContacts(ownerId) {
    const links = await prisma.familyMember.findMany({
      where: { owner_id: ownerId },
      include: { member: true }
    });
    return links.map(l => ({ name: l.member.name, phone: normalizePhone(l.member.phone) }));
  }

  const telegramIds = device =>
    String(device?.telegram_chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);

  async function telegram(chatId, text) {
    const res = await fetchImpl(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`Telegram ${res.status}`);
  }

  // `reached` counts contacts for whom at least one message or call was accepted by the provider.
  async function send({ ownerId, device, text, speech, call = false }) {
    const targets = [];
    const phones = new Set((await familyContacts(ownerId)).map(c => c.phone).filter(Boolean));

    for (const phone of phones) {
      const jobs = [];
      if (twilioClient) {
        jobs.push(() => twilioClient.messages.create({ body: text, from: twilioPhone, to: phone }));
        if (call) {
          const say = `<Say voice="Polly.Kajal-Neural" language="hi-IN">${xml(speech || text)}</Say>`;
          jobs.push(() => twilioClient.calls.create({
            twiml: `<Response>${say}<Pause length="1"/>${say}</Response>`,
            from: twilioPhone,
            to: phone
          }));
        }
      }
      targets.push(jobs);
    }
    if (telegramToken) {
      for (const chatId of telegramIds(device)) targets.push([() => telegram(chatId, text)]);
    }

    const outcomes = await Promise.all(targets.map(async jobs => {
      const results = await Promise.allSettled(jobs.map(job => withTimeout(job(), 10000)));
      results.filter(r => r.status === 'rejected')
        .forEach(r => log.error('[Pendant alert]', r.reason?.message));
      return results.some(r => r.status === 'fulfilled');
    }));

    return { reached: outcomes.filter(Boolean).length, recipients: targets.length };
  }

  return {
    send,
    familyContacts,
    channels: { twilio: Boolean(twilioClient), telegram: Boolean(telegramToken) }
  };
}

module.exports = { createNotifier, normalizePhone };
