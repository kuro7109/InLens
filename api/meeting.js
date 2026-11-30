// POST /api/meeting
//   { action: "join",  url, joinAt?, botName? }  -> { id, state }
//   { action: "check", id }                      -> { state, sub?, text?, speakers? }
//   { action: "leave", id }                      -> { ok }
// Sends the InLens notetaker into a Google Meet, Zoom or Teams call through Recall.ai, then hands the
// transcript back to the app, which analyses it like any other interview.
// Needs RECALL_API_KEY. RECALL_REGION defaults to us-west-2 (use the region your Recall.ai key belongs to).
// Optional: RECALL_LANGUAGE (e.g. "en", "hi") and RECALL_TRANSCRIPT=meeting_captions to use the call's own captions.
const { readBody, guard, str } = require('./_shared');

const BASE = () => `https://${process.env.RECALL_REGION || 'us-west-2'}.recall.ai/api/v1`;
const MEETING_URL = /^https:\/\/(meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?[\w=&%-]*)?|([\w-]+\.)?zoom\.us\/(j|my|w)\/[\w./?=&%-]+|teams\.(microsoft|live)\.com\/\S+)$/i;
const BOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONSENT = 'Hi, I\'m InLens, a notetaker for this interview. I\'ll take notes so the interviewer can focus on you. Say so anytime if you\'d rather I leave.';

async function recall(path, method = 'GET', body) {
  const r = await fetch(BASE() + path, {
    method,
    headers: { authorization: 'Token ' + process.env.RECALL_API_KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  let j = {};
  try { j = await r.json(); } catch (_) {}
  return { ok: r.ok, status: r.status, j };
}

function provider() {
  if (process.env.RECALL_TRANSCRIPT === 'meeting_captions') return { meeting_captions: process.env.RECALL_LANGUAGE ? { language_code: process.env.RECALL_LANGUAGE } : {} };
  return { recallai_streaming: process.env.RECALL_LANGUAGE ? { language_code: process.env.RECALL_LANGUAGE } : {} };
}

// The latest status code, whichever shape the bot object uses.
function latest(bot) {
  const list = Array.isArray(bot.status_changes) ? bot.status_changes : [];
  const last = list[list.length - 1] || bot.status || {};
  return { code: String(last.code || ''), sub: String(last.sub_code || '') };
}

const STATE = {
  ready: 'scheduled', joining_call: 'joining', in_waiting_room: 'waiting_room',
  in_call_not_recording: 'in_call', recording_permission_allowed: 'in_call', recording_permission_denied: 'denied',
  in_call_recording: 'recording', call_ended: 'processing', done: 'done', fatal: 'failed'
};

// Recall.ai transcript JSON -> "Name: words" lines, one per speaker turn. Names are kept to the
// characters the app's speaker-label parser understands; the app swaps them for Interviewer / P-ids.
function toText(segments) {
  const people = new Map(), turns = [];
  let last = null;
  for (const s of Array.isArray(segments) ? segments : []) {
    const p = s.participant || {};
    const key = p.id != null ? 'id' + p.id : 'n' + (p.name || '?');
    if (!people.has(key)) {
      let name = String(p.name || '').replace(/[^A-Za-z0-9 .'()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 28).trim();
      if (!/^[A-Za-z]/.test(name) || [...people.values()].some(v => v.name === name)) name = 'Speaker ' + (people.size + 1);
      people.set(key, { name, host: !!p.is_host });
    }
    const words = (Array.isArray(s.words) ? s.words : []).map(w => w && w.text).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!words) continue;
    if (last && last.key === key) last.text += ' ' + words;
    else { last = { key, text: words }; turns.push(last); }
  }
  return { text: turns.map(t => `${people.get(t.key).name}: ${t.text}`).join('\n').slice(0, 120000), speakers: [...people.values()] };
}

module.exports = async (req, res) => {
  if (!guard(req, res, 'RECALL_API_KEY')) return;
  const b = readBody(req);
  try {
    if (b.action === 'join') {
      const url = str(b.url, 600).trim();
      if (!MEETING_URL.test(url)) return res.status(400).json({ error: 'Paste a Google Meet, Zoom or Microsoft Teams link.' });
      const body = { meeting_url: url, bot_name: str(b.botName, 40).trim() || 'InLens Notetaker', recording_config: { transcript: { provider: provider() } }, chat: { on_bot_join: { send_to: 'everyone', message: CONSENT } } };
      if (b.joinAt) {
        const t = Date.parse(b.joinAt);
        if (!t || t < Date.now() - 60000 || t > Date.now() + 30 * 864e5) return res.status(400).json({ error: 'Pick a start time in the next 30 days.' });
        if (t > Date.now() + 60000) body.join_at = new Date(t).toISOString();
      }
      let r = await recall('/bot/', 'POST', body);
      if (!r.ok && r.status === 400) { delete body.chat; r = await recall('/bot/', 'POST', body); } // older accounts may not accept the join message
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) return res.status(503).json({ error: 'The meeting agent is not set up on this deployment.' });
        if (r.status === 429 || r.status === 507) return res.status(429).json({ error: 'The notetaker is busy. Try again in a minute.' });
        return res.status(400).json({ error: 'The notetaker could not be sent to that link.' });
      }
      return res.status(200).json({ id: r.j.id, state: body.join_at ? 'scheduled' : 'joining' });
    }

    const id = str(b.id, 40);
    if (!BOT_ID.test(id)) return res.status(400).json({ error: 'Unknown meeting.' });

    if (b.action === 'leave') {
      let r = await recall(`/bot/${id}/leave_call/`, 'POST');
      if (!r.ok) r = await recall(`/bot/${id}/`, 'DELETE'); // a scheduled bot that hasn't joined yet is deleted instead
      return res.status(200).json({ ok: r.ok });
    }

    if (b.action === 'check') {
      const r = await recall(`/bot/${id}/`);
      if (r.status === 404) return res.status(200).json({ state: 'gone' });
      if (!r.ok) return res.status(502).json({ error: 'Could not reach the notetaker.' });
      const { code, sub } = latest(r.j);
      const state = STATE[code] || (code ? 'in_call' : 'scheduled');
      if (state !== 'done') return res.status(200).json({ state, sub });
      const rec = (Array.isArray(r.j.recordings) ? r.j.recordings : [])[0];
      const tr = rec && rec.media_shortcuts && rec.media_shortcuts.transcript;
      if (!rec || !tr) return res.status(200).json({ state: 'empty', sub });
      const tcode = tr.status && tr.status.code;
      if (tcode === 'failed') return res.status(200).json({ state: 'failed', sub: 'transcript_failed' });
      const dl = tr.data && tr.data.download_url;
      if (!dl) return res.status(200).json({ state: 'processing' });
      const t = await fetch(dl);
      if (!t.ok) return res.status(200).json({ state: 'processing' });
      const out = toText(await t.json());
      if (!out.text.trim()) return res.status(200).json({ state: 'empty' });
      return res.status(200).json({ state: 'ready', text: out.text, speakers: out.speakers });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (_) {
    return res.status(502).json({ error: 'Could not reach the notetaker.' });
  }
};
