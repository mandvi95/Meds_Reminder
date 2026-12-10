'use strict';
// Hindi voice assistant: understands the pendant recording and speaks the answer (Gemini API).

const ACTIONS = ['none', 'emergency', 'dose_taken', 'dose_skipped', 'dose_snooze', 'check_pulse'];

// Checked on the transcript as a safety net, in case the model misses an emergency.
const EMERGENCY_PATTERNS = [
  /बचाओ|बचाइए|बचा लो|बचा लीजिए/,
  /सीने में\s*(बहुत\s*|तेज़?\s*)?दर्द/,
  /(सांस|साँस)\s*(नहीं|नही)\s*(आ|ली|ले)/,
  /मैं\s+गिर\s*(गया|गई|गयी|पड़ा|पड़ी)/,
  /गिर\s*(गया|गई|गयी)\s*(हूँ|हूं)/,
  /\bhelp me\b|\bbachao\b|\bemergency\b|chest pain|can'?t breathe/i
];

const looksLikeEmergency = text => EMERGENCY_PATTERNS.some(p => p.test(String(text || '')));

const INSTRUCTIONS = `You are the voice assistant inside a care pendant worn by an elderly person in India.
The audio is what the wearer just said. Reply in simple spoken Hindi (Devanagari script), warm and respectful,
at most 40 words. If the wearer speaks another language, reply in that language.
Choose exactly one action:
- "emergency": the wearer asks for help, reports a fall, chest pain, trouble breathing, fainting, heavy bleeding or similar danger.
- "dose_taken": the wearer says they have taken the medicine that is due now.
- "dose_skipped": the wearer clearly says they will not take the due medicine.
- "dose_snooze": the wearer asks to be reminded later.
- "check_pulse": the wearer asks to check heart rate, pulse or oxygen now.
- "none": everything else.
Saying they have NOT taken it yet is not "dose_taken".
Use only the facts given below about medicines and readings. Never diagnose, never change a dose, never suggest a new
medicine; ask them to speak to their doctor or family for medical decisions. The pendant itself handles sending
alerts, so for an emergency just reassure them briefly. Do not claim you have already called anyone.
If the audio is silent or unclear, ask them to repeat.
Answer with JSON only: {"transcript": string, "action": string, "reply": string}`;

const SCHEMA = {
  type: 'object',
  properties: {
    transcript: { type: 'string' },
    action: { type: 'string', enum: ACTIONS },
    reply: { type: 'string' }
  },
  required: ['transcript', 'action', 'reply']
};

function parseAnswer(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI answer was not JSON');
  const data = JSON.parse(text.slice(start, end + 1));
  const transcript = String(data.transcript || '');
  let action = ACTIONS.includes(data.action) ? data.action : 'none';
  if (looksLikeEmergency(transcript)) action = 'emergency';
  return { transcript, action, reply: String(data.reply || '').trim().slice(0, 400) };
}

// Linear resampling of 16-bit mono PCM.
function resample(pcm, from, to) {
  if (from === to) return pcm;
  const inCount = Math.floor(pcm.length / 2);
  const outCount = Math.floor(inCount * to / from);
  const out = Buffer.alloc(outCount * 2);
  for (let i = 0; i < outCount; i++) {
    const pos = i * from / to;
    const a = Math.floor(pos);
    const b = Math.min(a + 1, inCount - 1);
    const value = pcm.readInt16LE(a * 2) * (1 - (pos - a)) + pcm.readInt16LE(b * 2) * (pos - a);
    out.writeInt16LE(Math.round(value), i * 2);
  }
  return out;
}

// Accepts a WAV file or headerless little-endian PCM and returns 16 kHz mono PCM.
function toPcm16k(audio, mimeType = '') {
  if (audio.length > 12 && audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE') {
    let rate = 0;
    let offset = 12;
    while (offset + 8 <= audio.length) {
      const id = audio.toString('ascii', offset, offset + 4);
      const size = audio.readUInt32LE(offset + 4);
      const body = offset + 8;
      if (id === 'fmt ') {
        if (audio.readUInt16LE(body + 2) !== 1 || audio.readUInt16LE(body + 14) !== 16) {
          throw new Error('Unsupported speech audio format');
        }
        rate = audio.readUInt32LE(body + 4);
      } else if (id === 'data') {
        if (!rate) throw new Error('Speech audio has no format information');
        const length = Math.min(size, audio.length - body) & ~1;
        return resample(audio.subarray(body, body + length), rate, 16000);
      }
      offset = body + size + (size & 1);
    }
    throw new Error('Speech audio has no data');
  }
  const rate = Number((/rate=(\d+)/.exec(mimeType) || [])[1]) || 16000;
  return resample(audio.subarray(0, audio.length & ~1), rate, 16000);
}

function createAi({
  apiKey = process.env.GEMINI_API_KEY,
  chatModel = process.env.GEMINI_CHAT_MODEL || 'gemini-3.5-flash-lite',
  ttsModel = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts',
  voice = process.env.GEMINI_VOICE || 'Sulafat',
  fetchImpl = (...args) => fetch(...args)
} = {}) {
  async function generate(model, body, timeoutMs) {
    const res = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      }
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Gemini ${res.status}: ${String(json?.error?.message || '').slice(0, 200)}`);
      err.upstream = res.status;
      throw err;
    }
    return (json?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought);
  }

  return {
    enabled: Boolean(apiKey),

    async understand(wav, context) {
      const body = {
        systemInstruction: { parts: [{ text: `${INSTRUCTIONS}\n\n${context}` }] },
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }] }],
        generationConfig: {
          maxOutputTokens: 2048,
          responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: SCHEMA } }
        }
      };
      let parts;
      try {
        parts = await generate(chatModel, body, 25000);
      } catch (err) {
        if (err.upstream !== 400) throw err;
        // Some models reject the structured-output setting; the prompt already asks for JSON.
        delete body.generationConfig.responseFormat;
        parts = await generate(chatModel, body, 25000);
      }
      return parseAnswer(parts.map(p => p.text || '').join(''));
    },

    async speak(text) {
      const parts = await generate(ttsModel, {
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          responseFormat: { audio: { mimeType: 'AUDIO_L16', sampleRate: 16000 } },
          speechConfig: { voiceConfig: { voice } }
        }
      }, 30000);
      const audio = parts.find(p => p.inlineData?.data)?.inlineData;
      if (!audio) throw new Error('Gemini returned no audio');
      const pcm = toPcm16k(Buffer.from(audio.data, 'base64'), audio.mimeType);
      if (!pcm.length || pcm.length > 16000 * 2 * 35) throw new Error('Unexpected speech length');
      return pcm;
    }
  };
}

module.exports = { createAi, looksLikeEmergency, parseAnswer, toPcm16k, ACTIONS };
