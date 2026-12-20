// Backend: holds the API key and does ALL Gemini work. The frontend only calls /api/*.
const http = require('http'), fs = require('fs'), path = require('path');

for (const l of (fs.existsSync(path.join(__dirname, '.env')) ? fs.readFileSync(path.join(__dirname, '.env'), 'utf8') : '').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}
const KEY = process.env.GEMINI_API_KEY, PORT = process.env.PORT || 3000;
const ORIGIN = process.env.FRONTEND_ORIGIN || '*';          // set to your site URL when hosted separately
const DAILY_CAP = +process.env.DAILY_CAP || 150;             // per visitor IP per day
if (!KEY) { console.error('GEMINI_API_KEY missing'); process.exit(1); }

const TEXT_MODEL = 'gemini-3.5-flash-lite';
const TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
const SONG_PROMPT = 'Listen to this music. Reply with JSON only: {"sections":[{"start":seconds,"end":seconds,"label":"intro|verse|build|drop|breakdown|outro"}],"drops":[seconds],"energy":"low|medium|high"}. Times are seconds from the start of this clip. Mark each place where the beat drops or the energy jumps.';

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

async function gemini(model, body, ms = 90000) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status, (j.error && j.error.message) || 'Gemini said ' + r.status);
  return j;
}
const partsOf = j => (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
const parseJson = j => JSON.parse(partsOf(j).map(p => p.text || '').join('').replace(/```json|```/g, '').trim());

const routes = {
  async '/api/voice'({ text, style, voice, model }) {
    text = String(text || '').trim(); if (!text || text.length > 5000) throw new HttpError(400, 'Bad script');
    if (!TTS_MODELS.includes(model)) model = TTS_MODELS[0];
    const vn = String(voice || 'Kore').replace(/[^A-Za-z]/g, '') || 'Kore', st = String(style || '').trim();
    const j = await gemini(model, {
      contents: [{ parts: [{ text: st ? 'Say ' + st + ': ' + text : text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: vn } } } },
    });
    const pt = partsOf(j).find(p => p.inlineData || p.inline_data), d = pt && (pt.inlineData || pt.inline_data);
    if (!d || !d.data) throw new HttpError(502, 'Gemini returned no audio');
    return { audio: { data: d.data, mimeType: d.mimeType || d.mime_type || '' } };
  },
  async '/api/analyse-song'({ audio }) {
    if (!audio || typeof audio !== 'string') throw new HttpError(400, 'No audio');
    return parseJson(await gemini(TEXT_MODEL, {
      contents: [{ parts: [{ text: SONG_PROMPT }, { inline_data: { mime_type: 'audio/wav', data: audio } }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: .2 },
    }));
  },
  async '/api/plan'({ prompt }) {
    prompt = String(prompt || ''); if (!prompt || prompt.length > 20000) throw new HttpError(400, 'Bad prompt');
    return parseJson(await gemini(TEXT_MODEL, {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: .3, maxOutputTokens: 700 },
    }));
  },
};

const used = new Map(); // ip+day -> count
function underCap(ip) {
  const k = ip + new Date().toISOString().slice(0, 10), n = (used.get(k) || 0) + 1;
  if (used.size > 5000) used.clear(); used.set(k, n); return n <= DAILY_CAP;
}
const send = (res, s, o) => { res.writeHead(s, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ORIGIN }); res.end(JSON.stringify(o)); };
const FRONT = path.join(__dirname, '..', 'frontend'), TYPES = { '.html': 'text/html', '.js': 'text/javascript' };

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end(); }
  if (routes[url]) {
    if (req.method !== 'POST') return send(res, 405, { error: { message: 'Use POST' } });
    try {
      const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
      if (!underCap(ip)) throw new HttpError(429, `Daily Gemini limit reached (${DAILY_CAP} per day). Try again tomorrow.`);
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 15e6) throw new HttpError(413, 'Too large'); chunks.push(c); }
      send(res, 200, await routes[url](JSON.parse(Buffer.concat(chunks).toString() || '{}')));
    } catch (e) { send(res, e.status || 500, { error: { message: e.status ? e.message : 'Server error' } }); }
    return;
  }
  const f = url === '/' ? 'index.html' : path.basename(url); // local dev: also serve the frontend
  const fp = path.join(FRONT, f);
  if (!TYPES[path.extname(fp)] || !fs.existsSync(fp)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(fp)] }); fs.createReadStream(fp).pipe(res);
}).listen(PORT, () => console.log('http://localhost:' + PORT));
