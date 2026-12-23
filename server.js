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
const OR_MODELS = [ // tried in parallel; the first one in this list that returns valid JSON wins
  process.env.OR_MODEL_DEEPSEEK || 'deepseek/deepseek-v4-pro-0813',
  process.env.OR_MODEL_NEMOTRON || 'nvidia/nemotron-3.5-lightning',
];
if (!KEY && !OR_KEY) { console.error('Set GEMINI_API_KEY and/or OPENROUTER_API_KEY'); process.exit(1); }

const TEXT_MODEL = 'gemini-3.5-flash-lite';
const TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
const SONG_PROMPT = 'Listen to this music. Reply with JSON only: {"sections":[{"start":seconds,"end":seconds,"label":"intro|verse|build|drop|breakdown|outro"}],"drops":[seconds],"energy":"low|medium|high"}. Times are seconds from the start of this clip. Mark each place where the beat drops or the energy jumps.';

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
async function openrouter(model, system, prompt, ms = 90000) {
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OR_KEY, 'X-Title': 'Shanks Editor' },
    body: JSON.stringify({ model, temperature: .3, max_tokens: 2000, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(ms),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status, (j.error && j.error.message) || 'OpenRouter said ' + r.status);
  const txt = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '';
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b < a) throw new HttpError(502, model + ' returned no JSON');
  return { model, data: JSON.parse(txt.slice(a, b + 1)) };
}
async function askBoth(prompt, extra) {
  let system = 'You are the AI director inside a mobile beat-synced video editor for car and edit reels. You understand edit slang (phonk, hype, velocity, drop, whip, flash). Be decisive: infer missing details from the mood of the request and never return an empty object. Reply with a single JSON object only, no other text.';
  const ex = (Array.isArray(extra) ? extra : []).concat(learned).slice(-8).map(e => String(JSON.stringify(e)).slice(0, 600));
  if (ex.length) system += ' Past results the user approved (match their taste): ' + ex.join(' | ');
  const res = await Promise.allSettled(OR_MODELS.map(m => openrouter(m, system, prompt)));
  const ok = res.find(x => x.status === 'fulfilled');
  if (!ok) throw (res[0].reason instanceof HttpError ? res[0].reason : new HttpError(502, 'AI models failed'));
  return Object.assign({}, ok.value.data, { model: ok.value.model });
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
    if (OR_KEY) { const o = await askBoth(prompt, examples); o.remaining = remaining; return o; }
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
  if (url === '/api/health') return sendJson(res, 200, { version: 'openrouter-v3', openrouter: !!OR_KEY, gemini: !!KEY, models: OR_MODELS });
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
}).listen(PORT, () => console.log('http://localhost:' + PORT + ' | server openrouter-v3 | OpenRouter key ' + (OR_KEY ? 'FOUND' : 'MISSING') + ' | models: ' + OR_MODELS.join(', ')));
