// Puts a visitor version of the chat online through a free Cloudflare link.
// Visitors come in through their own small server that only knows how to chat, write websites and make pictures, so the
// controls for downloading, deleting and switching cannot be reached from the link at all.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { promisify } = require('util');
const dns = require('dns').promises;
const { spawn, execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const build = require('./build');
const lend = require('./lend');
const code = require('./code');

const EXE = process.env.CLOUDFLARED || path.join(os.homedir(), 'ModelSwitchboard', 'cloudflared', 'cloudflared.exe');
const scrypt = promisify(crypto.scrypt);
const WAIT = 15 * 60e3; // how long wrong guesses are remembered
const TRIES = 5, ALL_TRIES = 60; // per visitor, and for everyone together
const MAX_CHATS = 8; // answers being written at once
const STAY = 7 * 24 * 3600e3;

// Also used by the owner's own page, in server.js.
async function toFriend(res, model, body, headers = {}) {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  await lend.ask(model, body, abort.signal, (line) => {
    if (!res.headersSent) res.writeHead(200, { ...headers, 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    res.write(line);
  });
  res.end();
}

module.exports = ({ models, media, web, look, files, port }) => {
  let on = null; // { salt, hash, sessions, guesses, server, child, url, error }
  let lastError = null;
  let chats = 0;
  let searches = [];
  const VISITOR = 'v'; // starts the name of every picture made through the link. The owner's start with the time, so never with this.

  // 'same-origin', not 'no-referrer': with that, browsers send "Origin: null" and the passcode form gets refused.
  const safe = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'" };
  const send = (res, code, type, body, more) => { res.writeHead(code, { ...safe, 'content-type': type, ...more }); res.end(body); };
  const json = (res, code, data) => send(res, code, 'application/json', JSON.stringify(data));

  const askPage = (note) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Team chat</title><link rel="icon" href="/logo.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#01060f;color:#f5f8ff;font:17px/1.5 "Segoe UI",system-ui,sans-serif}form{width:min(320px,86vw);text-align:center}img{filter:drop-shadow(0 0 22px #0a6fffb3)}h1{margin:14px 0 4px}p{color:#aab6cc;margin:0 0 18px}.bad{color:#ff9c8c}label{display:block;text-align:left;margin-bottom:6px}input,button{box-sizing:border-box;width:100%;font:inherit;color:inherit;padding:12px 14px;border-radius:11px;border:2px solid #1b7bff;background:#03112f}button{margin-top:12px;background:#0869f5;font-weight:600;cursor:pointer}:focus-visible{outline:2px solid #5eaaff;outline-offset:2px}</style></head>
<body><form method="post" action="/unlock"><img src="/logo.svg" alt="" width="125" height="90"><h1>Team chat</h1><p${note ? ' class="bad" role="alert"' : ''}>${note || 'This chat is private.'}</p><label for="p">Passcode</label><input id="p" name="passcode" type="password" autocomplete="off" required autofocus><button>Open chat</button></form></body></html>`;

  async function read(req, limit) {
    let size = 0;
    const parts = [];
    for await (const c of req) { if ((size += c.length) > limit) throw new Error('That message is too long.'); parts.push(c); }
    return Buffer.concat(parts).toString('utf8');
  }

  function signedIn(req) {
    const token = /(?:^|;\s*)chat=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const until = token && on.sessions.get(token);
    return !!until && until > Date.now() && token;
  }

  // Counts a guess before checking it, so many at once can't slip through.
  function mayGuess(who) {
    const now = Date.now();
    for (const [k, g] of on.guesses) if (g.until < now) on.guesses.delete(k);
    const list = [[who, TRIES], ['*', ALL_TRIES]].map(([k, max]) => [on.guesses.get(k) || { n: 0, until: now + WAIT }, max, k]);
    if (list.some(([g, max]) => g.n >= max)) return false;
    for (const [g, , k] of list) { g.n++; on.guesses.set(k, g); }
    return true;
  }

  async function unlock(req, res) {
    const s = on;
    const who = String(req.headers['cf-connecting-ip'] || 'unknown').slice(0, 60);
    const given = (new URLSearchParams(await read(req, 2000)).get('passcode') || '').trim();
    if (!mayGuess(who)) return send(res, 429, 'text/html; charset=utf-8', askPage('Too many wrong tries. Wait 15 minutes.'));
    const hash = await scrypt(given, s.salt, 32);
    if (!crypto.timingSafeEqual(hash, s.hash)) return send(res, 401, 'text/html; charset=utf-8', askPage("That passcode isn't right."));
    s.guesses.delete(who);
    const all = s.guesses.get('*');
    if (all) all.n--;
    const token = crypto.randomBytes(32).toString('hex');
    if (s.sessions.size > 500) s.sessions.clear();
    s.sessions.set(token, Date.now() + STAY);
    send(res, 303, 'text/plain', '', { location: '/', 'set-cookie': `chat=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${STAY / 1000}` });
  }

  // Visitors can use every model on this PC, and the ones friends lend. One that is off comes on for them, see chat().
  async function guestState(who) {
    const s = await models.list();
    const mine = on?.pictures.get(who) || [], m = media.state();
    const ready = m.packs.filter((p) => p.kind === 'image' && p.ready).map(({ id, kind, title, size }) => ({ id, kind, title, size, ready: true }));
    // Each visitor hears only about their own pictures.
    const pictures = ready.length ? { packs: ready, job: m.job && mine.includes(m.job.id) ? m.job : null, made: m.made.filter((f) => mine.includes(f.split('.')[0])),
      errors: Object.fromEntries(mine.filter((id) => m.errors[id]).map((id) => [id, m.errors[id].replace(/ Details are in .*/s, ' Try again.')])), paused: [] } : null;
    return { guest: true, build: true, lend: true, lent: lend.list(), pics: !!look.seer(s.installed), seer: look.seer(s.installed), online: s.online, installed: s.installed.map(({ name, size, sees }) => ({ name, size, sees })),
      running: s.running.map(({ name }) => ({ name })), jobs: {}, loading: [], catalog: files.catalog.map(({ name, title }) => ({ name, title })), free: null, media: pictures };
  }

  // Pictures only, one at a time for the whole PC.
  async function make(req, res, who) {
    const body = JSON.parse(await read(req, 20e3));
    let id;
    try { id = media.start('image', body.prompt, body.maker, VISITOR); } catch (e) { return json(res, 400, { error: e.message }); }
    on.pictures.set(who, [...(on.pictures.get(who) || []), id].slice(-50));
    json(res, 200, { id });
  }
  async function cancelMake(req, res, who) {
    const { id } = JSON.parse(await read(req, 2000));
    if (on.pictures.get(who)?.includes(id)) media.cancel(id);
    json(res, 200, { ok: true });
  }
  async function picture(res, name) {
    const file = name.startsWith(VISITOR) && name.endsWith('.png') && media.file(name);
    const data = file && await fs.promises.readFile(file).catch(() => null);
    return data ? send(res, 200, 'image/png', data) : json(res, 404, { error: 'Not found' });
  }

  async function chat(req, res) {
    const body = JSON.parse(await read(req, 2e6));
    const messages = (Array.isArray(body.messages) ? body.messages : []).slice(-60)
      .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string').map(({ role, content }) => ({ role, content }));
    // At most one picture, on the message it came with. The page shrinks them before sending.
    const shown = (Array.isArray(body.messages) ? body.messages : []).slice(-60).findLast((m) => m?.role === 'user' && typeof m.images?.[0] === 'string' && typeof m.content === 'string');
    if (shown) {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(shown.images[0])) return json(res, 400, { error: 'That picture could not be read.' });
      const to = messages.findLast((m) => m.role === 'user' && m.content === shown.content);
      if (to) to.images = [shown.images[0]];
    }
    const site = typeof body.build?.request === 'string' && body.build.request.trim() ? body.build : null;
    if (!messages.length && !site) return json(res, 400, { error: 'Write a message first.' });
    if (lend.lent(body.model)) return await lentChat(req, res, body, messages, site);
    const have = await models.list();
    const looking = !!shown && body.model === look.seer(have.installed);
    if (!have.installed.some((m) => m.name === body.model)) return json(res, 400, { error: 'That model is not here.' });
    const off = !have.running.some((m) => m.name === body.model);
    if (media.busy()) return json(res, 503, { error: 'The PC is busy making a picture. Try again in a moment.' });
    if (chats >= MAX_CHATS) return json(res, 503, { error: 'Lots of people are chatting. Try again in a moment.' });
    chats++;
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const answer = async () => {
      const up = await models.ask(body.model, '/api/chat', { model: body.model, stream: true, keep_alive: off && !looking ? '5m' : -1,
        ...(site ? { messages: build.messages(site.request, site.page), options: build.OPTIONS } : { messages, options: { num_predict: 2048 } }) }, { signal: abort.signal });
      res.writeHead(200, { ...safe, 'content-type': 'application/x-ndjson' });
      await pipeline(Readable.fromWeb(up.body), res);
      };
      // Turning one on may push others off. look.run puts them back afterwards.
      await (looking || off ? look.run(body.model, answer) : answer());
    } finally { chats--; }
  }

  // Answers from a friend's PC. Words only: pictures are never sent there.
  async function lentChat(req, res, body, messages, site) {
    if (chats >= MAX_CHATS) return json(res, 503, { error: 'Lots of people are chatting. Try again in a moment.' });
    chats++;
    try { await toFriend(res, body.model, site ? { messages: build.messages(site.request, site.page), options: build.OPTIONS } : { messages: messages.map(({ role, content }) => ({ role, content })), options: { num_predict: 2048 } }, safe); }
    catch (e) { if (res.headersSent) return res.end(JSON.stringify({ error: e.message }) + '\n'); json(res, 503, { error: e.message }); }
    finally { chats--; }
  }

  async function search(req, res) {
    const now = Date.now();
    searches = searches.filter((t) => t > now - 60e3);
    if (searches.length >= 30) return json(res, 200, null); // carry on without the internet
    searches.push(now);
    const body = JSON.parse(await read(req, 20e3));
    json(res, 200, await web.find(body.text, body.before));
  }

  async function handle(req, res) {
    try {
      const host = on?.url && new URL(on.url).host;
      if (!host || req.headers.host !== host || (req.headers.origin && req.headers.origin !== on.url)) return send(res, 403, 'text/plain', 'Forbidden');
      const at = `${req.method} ${req.url.split('?')[0]}`;
      if (at === 'GET /logo.svg') return send(res, 200, 'image/svg+xml', await files.read('logo.svg'));
      if (at === 'POST /unlock') return await unlock(req, res);
      if (at.startsWith('POST /lend/')) return await lend.helper(req, at, read, (code, data) => json(res, code, data)); // these carry their own key
      const who = signedIn(req);
      if (!who) return at.startsWith('GET ') && !at.includes('/api/') ? send(res, 401, 'text/html; charset=utf-8', askPage()) : json(res, 401, { error: 'Enter the passcode first.' });
      if (at.startsWith('GET /media/')) return await picture(res, at.slice(11));
      switch (at) {
        case 'GET /': case 'GET /chat': return send(res, 200, 'text/html; charset=utf-8', String(await files.read('index.html')).replace('<body>', '<body class="guest">'));
        case 'GET /app.js': return send(res, 200, 'text/javascript; charset=utf-8', await files.read('app.js'));
        case 'GET /builder.js': return send(res, 200, 'text/javascript; charset=utf-8', await files.read('builder.js'));
        case 'GET /site-frame': return send(res, 200, 'text/html; charset=utf-8', await files.read('site-frame.html'), build.FRAME);
        case 'GET /style.css': return send(res, 200, 'text/css; charset=utf-8', await files.read('style.css'));
        case 'GET /lend.bat': return send(res, 200, 'application/octet-stream', await lend.program(new URL(req.url, on.url).searchParams.get('name'), on.url), { 'content-disposition': 'attachment; filename="lend-my-models.bat"' });
        case 'GET /api/state': return json(res, 200, await guestState(who));
        case 'POST /api/web':
        case 'POST /api/make':
        case 'POST /api/make-cancel':
        case 'POST /api/chat':
          if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 405, { error: 'Not allowed' });
          return await ({ 'POST /api/web': search, 'POST /api/make': make, 'POST /api/make-cancel': cancelMake }[at] || chat)(req, res, who);
        default: return json(res, 404, { error: 'Not found' });
      }
    } catch (e) {
      if (res.headersSent || res.destroyed) return res.destroy();
      json(res, 500, { error: 'Something went wrong. Try again.' });
    }
  }

  function stop(error = null) {
    const s = on;
    on = null;
    lastError = error;
    if (!s) return;
    lend.clear();
    const job = media.state().job;
    if (job?.id.startsWith(VISITOR)) media.cancel(job.id);
    s.forget?.();
    s.child?.kill();
    s.server?.close();
    s.server?.closeAllConnections();
  }

  // A new address takes a moment to spread. Asking for it too early makes this PC remember it as missing, so wait first.
  async function settle(s, url) {
    for (const secs of [12, 20, 20]) {
      await new Promise((r) => setTimeout(r, secs * 1000));
      if (on !== s) return;
      if (await dns.resolve4(new URL(url).host).then(() => true, () => false)) break;
    }
    if (on !== s) return;
    s.url = url;
    s.forget = code.keep(url, (c) => { s.code = c; });
  }

  // Sharing needs Cloudflare's own program. It is only kept if Windows confirms that Cloudflare signed it.
  let getting = null;
  async function getProgram() {
    const part = EXE.replace(/\.exe$/i, '') + '.part.exe';
    try {
      fs.mkdirSync(path.dirname(EXE), { recursive: true });
      const res = await fetch('https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe');
      if (!res.ok) throw new Error();
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
      const { stdout } = await promisify(execFile)('powershell', ['-NoProfile', '-Command', '$s = Get-AuthenticodeSignature -LiteralPath $env:TC_PART; "$($s.Status)|$($s.SignerCertificate.Subject)"'], { windowsHide: true, env: { ...process.env, TC_PART: part } });
      if (!/^Valid\|.*O="Cloudflare, Inc\."/.test(stdout)) throw new Error();
      fs.renameSync(part, EXE);
    } catch { fs.rmSync(part, { force: true }); throw new Error("Cloudflare's sharing program could not be downloaded. Try again in a moment."); }
  }

  async function start(passcode) {
    if (on) throw new Error('The chat is already online.');
    const pass = String(passcode || '').trim();
    if (pass.length < 8) throw new Error('Use a passcode with at least 8 characters.');
    if (!fs.existsSync(EXE)) await (getting ||= getProgram().finally(() => { getting = null; }));
    if (on) throw new Error('The chat is already online.');
    const s = on = { salt: crypto.randomBytes(16), sessions: new Map(), guesses: new Map(), pictures: new Map(), url: null };
    lastError = null;
    try {
      s.hash = await scrypt(pass, s.salt, 32);
      s.server = http.createServer(handle);
      await new Promise((ok, no) => s.server.once('error', no).listen(port, '127.0.0.1', ok));
    } catch (e) { stop('Sharing could not start.'); throw new Error('Sharing could not start.'); }
    if (on !== s) return s.server.close();
    s.child = spawn(EXE, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '', found = null;
    s.child.stderr.on('data', (d) => {
      if (s.url) return;
      log = (log + d).slice(-20000);
      found ||= /https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/.exec(log)?.[0];
      if (found && !s.checking && /Registered tunnel connection/.test(log)) { s.checking = true; settle(s, found); }
    });
    const ended = () => { if (on === s) stop('The link was closed. Put it online again to get a new one.'); };
    s.child.on('error', ended);
    s.child.on('exit', ended);
    setTimeout(() => { if (on === s && !s.checking) stop("Cloudflare didn't give out a link. Try again in a minute."); }, 60e3).unref();
  }

  return { start, stop, state: () => ({ on: !!on, url: on?.url || null, code: on?.code || null, error: lastError, needs: !fs.existsSync(EXE), visitors: on?.sessions.size || 0 }) };
};

module.exports.toFriend = toFriend;
