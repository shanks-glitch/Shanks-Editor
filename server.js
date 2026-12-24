// Backend for the Shanks editor. Holds the API keys (Gemini for audio/voice, OpenRouter for DeepSeek + Nemotron text AI).
// The frontend only calls /api/voice, /api/song-analysis, /api/ai-json.
const http = require('http'), fs = require('fs'), path = require('path');

for (const l of (fs.existsSync(path.join(__dirname, '.env')) ? fs.readFileSync(path.join(__dirname, '.env'), 'utf8') : '').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}
const KEY = process.env.GEMINI_API_KEY, PORT = process.env.PORT || 3000;
const ORIGIN = process.env.FRONTEND_ORIGIN || '*';
const DAILY_CAP = +process.env.DAILY_CAP || 150;
const OR_KEY = process.env.OPENROUTER_API_KEY;
// Free Nemotron/Gemma first, then cheap paid Lightning and DeepSeek as backups; tried in order until one returns valid JSON (saves tokens: one call per request unless one fails)
const OR_MODELS = (process.env.OR_MODELS || 'nvidia/nemotron-3.5-super-vl:free,google/gemma-4-26b-a4b-it:free,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free,nvidia/nemotron-3.5-lightning,deepseek/deepseek-v4-pro-0813').split(',').map(x => x.trim()).filter(Boolean);
const OR_DECISION = process.env.OR_DECISION_MODEL || 'nvidia/nemotron-3.5-decision-8b:free'; // fast yes/no classifier, runs before the chat model
if (!KEY && !OR_KEY) { console.error('Set GEMINI_API_KEY and/or OPENROUTER_API_KEY'); process.exit(1); }

const TEXT_MODEL = 'gemini-3.5-flash-lite';
const TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
const SONG_PROMPT = 'Listen to this music. Reply with JSON only: {"sections":[{"start":seconds,"end":seconds,"label":"intro|verse|build|drop|breakdown|outro"}],"drops":[seconds],"energy":"low|medium|high","bpm":number}. Times are seconds from the start of this clip, accurate to 0.1s. Mark each place where the beat drops or the energy jumps (up to 6). bpm is the main tempo you feel when tapping your foot: not half time and not double time.';

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

async function gemini(model, body, ms = 90000) {
  if (!KEY) throw new HttpError(503, 'GEMINI_API_KEY is not set on the server');
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status, (j.error && j.error.message) || 'Gemini said ' + r.status);
  return j;
}
// ---- OpenRouter (DeepSeek + Nemotron) ----
const learned = []; // good examples the editor reported; used as few-shot hints (kept in memory, lost on restart)
async function openrouter(model, system, prompt, ms = 60000) {
  const call = async withReasoning => {
    const body = { model, temperature: .3, max_tokens: 1500, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] };
    if (withReasoning) body.reasoning = { enabled: false };
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OR_KEY, 'X-Title': 'Shanks Editor' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new HttpError(r.status, (j.error && j.error.message) || 'OpenRouter said ' + r.status);
    return j;
  };
  let j; try { j = await call(true); } catch (e) { if (e.status === 400) j = await call(false); else throw e; }
  const txt = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '';
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b < a) throw new HttpError(502, model + ' returned no JSON');
  return { model, data: JSON.parse(txt.slice(a, b + 1)) };
}
let decisionLogged = false;
const yn = v => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|yes|false|no)$/i.test(v)) return /^(true|yes)$/i.test(v);
  if (v && typeof v === 'object') {
    for (const k of ['answer', 'value', 'result', 'choice', 'label', 'decision', 'prediction']) { const r = yn(v[k]); if (r !== null && v[k] !== undefined) return r; }
    for (const k of ['probability', 'p_true', 'probability_true', 'yes', 'true']) if (typeof v[k] === 'number') return v[k] >= .5;
    if (v.probabilities && typeof v.probabilities.true === 'number') return v.probabilities.true >= .5;
  }
  return null;
};
async function decide(text) { // Nemotron Decision 8B: cheap yes/no reading of the request, passed to the chat model as a hint
  if (!OR_DECISION || !text) return '';
  try {
    const q = (i, t, f) => ({ type: 'noul', instructions: i, criteria: { true: t, false: f } });
    const r = await fetch('https://openrouter.ai/api/v1/decisions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OR_KEY },
      body: JSON.stringify({ model: OR_DECISION, state: text.slice(0, 500), questions: {
        aggressive: q('Does the request ask for a fast, hard, intense edit?', 'Fast, hard, aggressive, hype, phonk or intense', 'Calm, smooth, slow, gentle or cinematic'),
        drop_effects: q('Does the request want visual effects on the beat drops?', 'Mentions flash, shake, zoom, glitch or impact on drops or hits', 'No effects on drops mentioned'),
        speed_ramps: q('Does the request want slow motion or speed ramps?', 'Mentions velocity, slow motion, slow-mo, ramps or speed changes', 'No speed changes mentioned'),
      } }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (!decisionLogged) { decisionLogged = true; console.log('decision sample (' + r.status + '):', JSON.stringify(j).slice(0, 600)); }
    if (!r.ok) return '';
    const root = j.decisions || j.results || j.answers || j, out = [];
    for (const k of ['aggressive', 'drop_effects', 'speed_ramps']) { const v = yn(root[k]); if (v !== null) out.push(k + '=' + (v ? 'yes' : 'no')); }
    return out.length ? ' A fast classifier read the request: ' + out.join(', ') + '. Trust it unless the request clearly says otherwise.' : '';
  } catch (e) { return ''; }
}
async function askChain(prompt, extra) {
  let system = 'You are the AI director inside a mobile beat-synced video editor for car and edit reels. You understand edit slang (phonk, hype, velocity, drop, whip, flash). Be decisive: infer missing details from the mood of the request and never return an empty object. Reply with a single JSON object only, no other text.';
  const k = prompt.lastIndexOf('Request: ');
  if (k >= 0) system += await decide(prompt.slice(k + 9));
  const ex = (Array.isArray(extra) ? extra : []).concat(learned).slice(-8).map(e => String(JSON.stringify(e)).slice(0, 600));
  if (ex.length) system += ' Past results the user approved (match their taste): ' + ex.join(' | ');
  let last;
  for (const m of OR_MODELS) {
    try { const r = await openrouter(m, system, prompt); return Object.assign({}, r.data, { model: r.model }); }
    catch (e) { last = e; console.log('model failed:', m, e.status || '', String(e.message).slice(0, 120)); }
  }
  throw last instanceof HttpError ? last : new HttpError(502, 'AI models failed');
}

const partsOf = j => (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
const parseJson = j => JSON.parse(partsOf(j).map(p => p.text || '').join('').replace(/```json|```/g, '').trim());

// routes return either a JSON-able object, or {__blob: Buffer, __type: 'audio/wav'} for raw bytes
const routes = {
  async '/api/voice'({ text, style, voice, model }) {
    text = String(text || '').trim(); if (!text || text.length > 5000) throw new HttpError(400, 'Type the words to speak first');
    if (!TTS_MODELS.includes(model)) model = TTS_MODELS[0];
    const vn = String(voice || 'Kore').replace(/[^A-Za-z]/g, '') || 'Kore', st = String(style || '').trim();
    const j = await gemini(model, {
      contents: [{ parts: [{ text: st ? 'Say ' + st + ': ' + text : text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: vn } } } },
    });
    const pt = partsOf(j).find(p => p.inlineData || p.inline_data), d = pt && (pt.inlineData || pt.inline_data);
    if (!d || !d.data) throw new HttpError(502, 'Gemini returned no audio');
    // Convert the base64 PCM Gemini returns into a WAV file, same as the old frontend code did.
    const rate = +((/rate=(\d+)/.exec(d.mimeType || d.mime_type || '') || [])[1]) || 24000;
    const pcm = Buffer.from(d.data, 'base64');
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
    return { __blob: Buffer.concat([header, pcm]), __type: 'audio/wav' };
  },
  async '/api/song-analysis'({ audio }) {
    if (!audio || typeof audio !== 'string') throw new HttpError(400, 'No audio');
    return parseJson(await gemini(TEXT_MODEL, {
      contents: [{ parts: [{ text: SONG_PROMPT }, { inline_data: { mime_type: 'audio/wav', data: audio } }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: .2 },
    }));
  },
  async '/api/ai-feedback'({ result }) { // editor can report a result the user kept, so future answers match their taste
    if (result && typeof result === 'object') { learned.push(result); if (learned.length > 50) learned.shift(); }
    return { ok: true, saved: learned.length };
  },
  async '/api/ai-json'({ prompt, examples }, remaining) {
    prompt = String(prompt || ''); if (!prompt || prompt.length > 20000) throw new HttpError(400, 'Bad prompt');
    if (OR_KEY) { const o = await askChain(prompt, examples); o.remaining = remaining; return o; }
    const out = parseJson(await gemini(TEXT_MODEL, {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: .3, maxOutputTokens: 700 },
    }));
    out.remaining = remaining; return out;
  },
};

const used = new Map(); // ip+day -> count
function bump(ip) {
  const k = ip + new Date().toISOString().slice(0, 10), n = (used.get(k) || 0) + 1;
  if (used.size > 5000) used.clear(); used.set(k, n); return n;
}
const sendJson = (res, s, o) => { res.writeHead(s, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ORIGIN }); res.end(JSON.stringify(o)); };
const FRONT = path.join(__dirname, '..', 'frontend'), TYPES = { '.html': 'text/html', '.js': 'text/javascript' };

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end(); }
  if (url === '/api/health') return sendJson(res, 200, { version: 'openrouter-v3', openrouter: !!OR_KEY, gemini: !!KEY, models: OR_MODELS, decision: OR_DECISION });
  if (routes[url]) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' });
    try {
      const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
      const n = bump(ip);
      if (n > DAILY_CAP) throw new HttpError(429, `Daily Gemini limit reached (${DAILY_CAP} per day). Try again tomorrow.`);
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 15e6) throw new HttpError(413, 'Too large'); chunks.push(c); }
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const out = await routes[url](body, DAILY_CAP - n);
      if (out && out.__blob) { res.writeHead(200, { 'Content-Type': out.__type, 'Access-Control-Allow-Origin': ORIGIN }); res.end(out.__blob); }
      else sendJson(res, 200, out);
    } catch (e) { sendJson(res, e.status || 500, { error: e.status ? e.message : 'Server error' }); }
    return;
  }
  const f = url === '/' ? 'index.html' : path.basename(url);
  const fp = path.join(FRONT, f);
  if (!TYPES[path.extname(fp)] || !fs.existsSync(fp)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(fp)] }); fs.createReadStream(fp).pipe(res);
}).listen(PORT, () => console.log('http://localhost:' + PORT + ' | server openrouter-v3 | OpenRouter key ' + (OR_KEY ? 'FOUND' : 'MISSING') + ' | models: ' + OR_MODELS.join(', ') + ' | decision: ' + OR_DECISION));
