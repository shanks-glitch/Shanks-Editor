// Serves index.html and proxies /gemini/* to Google, adding the key server-side.
const http = require('http'), fs = require('fs'), path = require('path');

// minimal .env loader (no dependencies)
for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}
const KEY = process.env.GEMINI_API_KEY, PORT = process.env.PORT || 3000;
if (!KEY) { console.error('GEMINI_API_KEY missing in .env'); process.exit(1); }

http.createServer(async (req, res) => {
  if (req.url.startsWith('/gemini/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    try {
      const r = await fetch('https://generativelanguage.googleapis.com' + req.url.slice(7), {
        method: req.method,
        headers: { 'Content-Type': req.headers['content-type'] || 'application/json', 'x-goog-api-key': KEY },
        body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
      });
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { res.writeHead(502); res.end(JSON.stringify({ error: { message: 'Proxy error' } })); }
    return;
  }
  const f = req.url === '/' || req.url.startsWith('/?') ? 'index.html' : null;
  if (!f) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  fs.createReadStream(path.join(__dirname, f)).pipe(res);
}).listen(PORT, () => console.log('http://localhost:' + PORT));
