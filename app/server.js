// Local website for running Ollama models. No dependencies: `node server.js`
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const storage = require('./storage');
const models = require('./libraries');
const web = require('./web');
const build = require('./build');
const lend = require('./lend');
const sites = require('./sites');
const { toFriend } = require('./share');

const PORT = Number(process.env.PORT) || 4600;
const CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8'));
const FILES = {
  '/': ['home.html', 'text/html'],
  '/home.css': ['home.css', 'text/css'],
  '/logo.svg': ['logo.svg', 'image/svg+xml'],
  '/chat': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/builder.js': ['builder.js', 'text/javascript'],
  '/site-frame': ['site-frame.html', 'text/html', build.FRAME],
};
const NAME = /^[a-zA-Z0-9][\w.\-/:]{0,150}$/;

// Downloads live here, not in the browser, so refreshing the page doesn't stop them.
const jobs = new Map(); // name -> { status, done, total, error, abort }
const loading = new Set();

const fullName = (n) => (n.split('/').pop().includes(':') ? n : n + ':latest');

const media = require('./media')({ models, turnOn });
const look = require('./look')({ models, turnOn });
const share = require('./share')({ models, media, web, look, port: PORT + 1,
  files: { catalog: CATALOG, read: (f) => fs.promises.readFile(path.join(__dirname, 'public', f)) } });
process.on('exit', () => { share.stop(); media.stop(); models.stop(); });
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit());

// Works with any chat model, including ones without tool support: it just writes a tag, and the page acts on it.
function abilities() {
  const kinds = ['image', 'video'].filter(media.ready);
  if (!kinds.length) return [];
  const lines = kinds.map((k) => `To make ${k === 'image' ? 'a picture' : 'a short video'}, write [${k}: ] with a detailed visual description after the colon.`);
  return [{ role: 'system', content: `You are a helpful assistant. You can also make ${kinds.map((k) => k + 's').join(' and ')} for the user. ${lines.join(' ')} Example: [${kinds[0]}: a red fox sleeping in fresh snow, soft morning light]. Most replies need no picture. Never add one to facts, maths, code, advice or small talk. Add one, at most, when the user asks to see something or when the answer is truly about how something looks.` }];
}

async function state() {
  const [have, room] = await Promise.all([models.list(), storage.best()]);
  const out = { ...have, jobs: {}, loading: [...loading], catalog: CATALOG, free: room.free, drive: room.drive, media: media.state(), share: { ...share.state(), site: sites.first() }, look: true, sites: sites.count(), lend: true, lent: lend.list() };
  for (const [name, j] of jobs) out.jobs[name] = { status: j.status, done: j.done, total: j.total, error: j.error };
  return out;
}

async function turnOn(name) {
  loading.add(name);
  try {
    // An empty generate loads the model; keep_alive -1 leaves it on until switched off.
    await (await models.ask(name, '/api/generate', { model: name, keep_alive: -1, stream: false })).text();
  } finally { loading.delete(name); }
}

async function download(name) {
  const existing = jobs.get(name);
  if (existing && !existing.error) return;
  const job = { status: 'Starting', done: 0, total: 0, error: null, abort: new AbortController() };
  jobs.set(name, job);
  const layers = new Map();
  try {
    const { res, done } = await models.pull(name, job.abort.signal);
    let buf = '';
    const dec = new TextDecoder();
    const line = (l) => {
      if (!l.trim()) return;
      const m = JSON.parse(l);
      if (m.error) throw new Error(m.error);
      job.status = m.status || job.status;
      if (m.digest && m.total) {
        layers.set(m.digest, [m.completed || 0, m.total]);
        job.done = job.total = 0;
        for (const [d, t] of layers.values()) { job.done += d; job.total += t; }
      }
    };
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      const parts = buf.split('\n');
      buf = parts.pop();
      parts.forEach(line);
    }
    line(buf);
    if (job.status !== 'success') throw new Error('The download stopped early. Try again to resume it.');
    done();
  } catch (e) {
    if (job.abort.signal.aborted) jobs.delete(name);
    else job.error = e.cause ? 'Lost connection to Ollama.' : e.message;
    return;
  }
  jobs.delete(name);
  await turnOn(name).catch((e) => jobs.set(name, { ...job, error: `Downloaded, but it could not turn on: ${e.message}` }));
}

async function chat(body, res) {
  if (media.busy()) throw new Error('Wait for the picture or video to finish first.');
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const up = await models.ask(body.model, '/api/chat',
    { model: body.model, stream: true, ...(body.build ? { messages: build.messages(body.build.request, body.build.page), options: build.OPTIONS }
      : { messages: [...(body.draft ? [] : abilities()), ...body.messages] }),
      // Team members take turns, so let Ollama drop them again unless they were switched on.
      keep_alive: body.brief ? '5m' : -1 }, { signal: abort.signal });
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  await pipeline(Readable.fromWeb(up.body), res);
}

// A model on a friend's PC. Only words go there, never pictures.
async function friendChat(body, res) {
  const messages = (body.messages || []).filter((m) => ['user', 'assistant'].includes(m?.role) && typeof m.content === 'string').map(({ role, content }) => ({ role, content }));
  try { await toFriend(res, body.model, body.build ? { messages: build.messages(body.build.request, body.build.page), options: build.OPTIONS } : { messages, options: { num_predict: 2048 } }); }
  catch (e) { if (!res.headersSent) throw e; res.end(JSON.stringify({ error: e.message }) + '\n'); }
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    if ((size += c.length) > 10e6) throw new Error('That message is too long.');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const json = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

async function sendMedia(req, res) {
  const file = media.file(req.url.slice(7));
  const stat = file && (await fs.promises.stat(file).catch(() => null));
  if (!stat) return json(res, 404, { error: 'Not found' });
  const head = { 'content-type': file.endsWith('.png') ? 'image/png' : 'video/webm', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400' };
  // Video players ask for the file in pieces.
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const from = m ? +m[1] : 0;
  const to = m && m[2] ? Math.min(+m[2], stat.size - 1) : stat.size - 1;
  if (from > to) { res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); return res.end(); }
  if (m) head['content-range'] = `bytes ${from}-${to}/${stat.size}`;
  res.writeHead(m ? 206 : 200, { ...head, 'content-length': to - from + 1 });
  await pipeline(fs.createReadStream(file, { start: from, end: to }), res);
}

const server = http.createServer(async (req, res) => {
  try {
    // Only this page, on this computer, may control Ollama. Blocks other websites from reaching in.
    const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
    const origin = req.headers.origin;
    const site = origin && sites.allowed(origin) ? origin : null; // a website the person connected, see sites.js
    if (!hosts.includes(req.headers.host) || (origin && !site && !hosts.some((h) => origin === 'http://' + h)))
      return json(res, 403, { error: 'Forbidden' });
    if (site) {
      res.setHeader('access-control-allow-origin', site);
      res.setHeader('vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-allow-private-network': 'true', 'access-control-max-age': '600' });
        return res.end();
      }
    }

    if (req.method === 'GET') {
      if (req.url === '/api/state') return json(res, 200, await state());
      if (req.url.split('?')[0] === '/connect') {
        if (site) return json(res, 403, { error: 'Forbidden' });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }); // nobody may dress this page up
        return res.end(sites.page(new URL(req.url, 'http://localhost').searchParams.get('site')));
      }
      if (req.url.startsWith('/media/')) return await sendMedia(req, res);
      const f = FILES[req.url];
      if (!f) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'content-type': f[1] + '; charset=utf-8', 'cache-control': 'no-cache', ...f[2] });
      return res.end(await fs.promises.readFile(path.join(__dirname, 'public', f[0])));
    }

    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json'))
      return json(res, 405, { error: 'Not allowed' });
    const body = await readJson(req);
    if (/^\/api\/(dis)?connect$/.test(req.url)) { // only from this PC's own page
      if (site || !origin) return json(res, 403, { error: 'Forbidden' });
      if (req.url === '/api/connect') sites.connect(body.site, body.data); else sites.disconnect(body.site);
      return json(res, 200, { ok: true });
    }
    if (req.url === '/api/handover') return json(res, 200, site ? sites.collect(site) : {});
    switch (req.url) {
      case '/api/share-on': await share.start(body.passcode); return json(res, 200, { ok: true });
      case '/api/look-done': await look.done(); return json(res, 200, { ok: true });
      case '/api/share-off': share.stop(); return json(res, 200, { ok: true });
      case '/api/web': return json(res, 200, await web.find(body.text, body.before));
      case '/api/make': return json(res, 200, { id: media.start(body.kind, body.prompt, body.maker) });
      case '/api/make-cancel': media.cancel(body.id); return json(res, 200, { ok: true });
      case '/api/pack-get': await media.install(body.pack); return json(res, 200, { ok: true });
      case '/api/pack-cancel': media.cancelInstall(body.pack); return json(res, 200, { ok: true });
      case '/api/pack-remove': media.remove(body.pack); return json(res, 200, { ok: true });
    }
    if (req.url === '/api/lend-remove') { lend.remove(body.from); return json(res, 200, { ok: true }); }
    if (req.url === '/api/chat' && lend.lent(body.model)) return await friendChat(body, res);
    if (typeof body.model !== 'string' || !NAME.test(body.model))
      return json(res, 400, { error: 'That is not a valid model name.' });
    const name = (body.model = fullName(body.model));

    switch (req.url) {
      case '/api/chat': return await (body.look ? look.run(name, () => chat(body, res)) : chat(body, res));
      case '/api/on':
        if (media.busy()) throw new Error('Wait for the picture or video to finish first.');
        look.switched(name, true);
        await turnOn(name); break;
      case '/api/off': look.switched(name, false); await (await models.ask(name, '/api/generate', { model: name, keep_alive: 0, stream: false })).text(); break;
      case '/api/download': download(name); break; // runs in the background
      case '/api/cancel': {
        const j = jobs.get(name);
        if (j) { j.abort.abort(); jobs.delete(name); }
        break;
      }
      case '/api/delete': await models.ask(name, '/api/delete', { model: name }, { method: 'DELETE' }); break;
      default: return json(res, 404, { error: 'Not found' });
    }
    json(res, 200, { ok: true });
  } catch (e) {
    if (res.headersSent || res.destroyed) return res.destroy();
    json(res, 500, { error: e.cause ? "Can't reach Ollama. Open the Ollama app and try again." : e.message });
  }
});

const openBrowser = () => {
  let url = `http://localhost:${PORT}`;
  console.log(`\n  Team chat is running at ${url}\n  Keep this window open. Close it to stop the website.\n`);
  // A copy downloaded from a website opens that website, after asking once if it may connect.
  try {
    const home = sites.clean(JSON.parse(fs.readFileSync(path.join(__dirname, 'website.json'), 'utf8')).url);
    if (home) url = sites.allowed(home) ? home + '/chat/' : `${url}/connect?site=${encodeURIComponent(home)}`;
  } catch {}
  if (process.argv.includes('--open') && process.platform === 'win32')
    spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore' });
};
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.log(`Port ${PORT} is already in use; the website is probably already running.`);
  openBrowser();
});
server.listen(PORT, '127.0.0.1', openBrowser);
