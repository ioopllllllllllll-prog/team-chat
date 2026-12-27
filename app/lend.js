// Friends on the shared link can lend models from their own PCs. A friend runs a small helper (helper.ps1), which
// only ever calls out to this website: it says which models it lends, asks for work, and sends the answers back.
// Everything a helper sends is treated as untrusted: only plain text of limited length gets through.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const GONE = 45e3; // a helper that has been silent this long is offline
const HOLD = 25e3; // how long a helper's question "any work?" is kept open
const MAX_LENDERS = 20, MAX_QUEUE = 5, MAX_ANSWER = 400e3;
const NAME = /^[a-zA-Z0-9][\w.\-/:]{0,150}$/;
const usable = (n) => typeof n === 'string' && NAME.test(n) && !/cloud|embed/i.test(n); // cloud models would use up the friend's own account

const lenders = new Map(); // key -> { from, models, seen, wake, queue, job }
const up = (l) => l.models.length > 0 && Date.now() - l.seen < GONE;

// "Sam", then "Sam 2". Keeps letters, numbers, spaces, ' and - only.
function nameFor(wanted) {
  const base = String(wanted || '').normalize('NFC').replace(/[^\p{L}\p{N}' -]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 20) || 'A friend';
  const taken = new Set([...lenders.values()].map((l) => l.from));
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base} ${i}`;
  return name;
}

// The program a friend runs, with the address and a key that can only lend.
async function program(wanted, url) {
  for (const [k, l] of lenders) if (Date.now() - l.seen > (l.models.length ? 10 : 60) * 60e3) drop(k);
  if (lenders.size >= MAX_LENDERS) throw new Error('Too many people are lending already.');
  const key = crypto.randomBytes(32).toString('hex');
  const from = nameFor(wanted);
  lenders.set(key, { from, models: [], seen: Date.now(), wake: null, queue: [], job: null });
  const script = await fs.promises.readFile(path.join(__dirname, 'helper.ps1'), 'utf8');
  return ['@echo off', 'title Lending models to Team chat', `set "TC_SITE=${url}"`, `set "TC_KEY=${key}"`, 'set "TC_FILE=%~f0"',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = [IO.File]::ReadAllText($env:TC_FILE); & ([scriptblock]::Create($t.Substring($t.IndexOf('#' + 'HELPER'))))"`,
    'echo.', 'pause', 'exit /b', '#HELPER', script].join('\n').replace(/\r?\n/g, '\r\n');
}

function drop(key) {
  const l = lenders.get(key);
  if (!l) return;
  lenders.delete(key);
  l.wake?.(null);
  for (const j of [l.job, ...l.queue]) j?.fail(`${l.from}'s PC stopped lending.`);
}

const list = () => [...lenders.values()].filter(up).flatMap((l) => l.models.map((m) => ({ name: `${m.name}@${l.from}`, size: m.size, from: l.from, busy: !!l.job })));

// Gives waiting work to a helper that is asking for some.
function hand(l) {
  if (l.job || !l.wake || !l.queue.length) return;
  l.job = l.queue.shift();
  l.wake(l.job);
}

// Runs one chat on a friend's PC. `out(line)` gets each piece of the answer.
function ask(model, body, signal, out) {
  const at = model.lastIndexOf('@');
  const base = model.slice(0, at), from = model.slice(at + 1);
  const l = [...lenders.values()].find((x) => x.from === from && up(x) && x.models.some((m) => m.name === base));
  if (!l) throw new Error('That friend is not lending this model any more.');
  if (l.queue.length >= MAX_QUEUE) throw new Error(`Lots of people are using ${from}'s PC. Try again in a moment.`);
  return new Promise((ok, no) => {
    const job = { id: crypto.randomBytes(12).toString('hex'), size: 0, body: JSON.stringify({ ...body, model: base, stream: true }), stopped: false, out };
    const finish = (fn, v) => {
      if (job.stopped) return;
      job.stopped = true; // the helper hears this the next time it reports, and stops too
      clearInterval(watch);
      signal.removeEventListener('abort', job.leave);
      l.queue = l.queue.filter((j) => j !== job);
      fn(v);
    };
    job.done = () => finish(ok);
    job.fail = (msg) => finish(no, new Error(msg));
    job.leave = () => job.fail('Stopped');
    const watch = setInterval(() => { if (Date.now() - l.seen > GONE) { if (l.job === job) l.job = null; job.fail(`${from}'s PC went offline.`); } }, 3000);
    signal.addEventListener('abort', job.leave);
    if (signal.aborted) return job.leave();
    l.queue.push(job);
    hand(l);
  });
}

// One line from the helper: keep the words, drop anything else.
function take(job, line) {
  let d;
  try { d = JSON.parse(line); } catch { return; }
  if (!d || job.stopped) return;
  if (d.error) return job.fail(`Their PC said: ${String(d.error).slice(0, 200)}`);
  const text = (v) => (typeof v === 'string' ? v : '');
  const message = { role: 'assistant', content: text(d.message?.content), thinking: text(d.message?.thinking) };
  if ((job.size += message.content.length + message.thinking.length) > MAX_ANSWER) return job.fail('The answer was too long.');
  job.out(JSON.stringify({ message, done: !!d.done }) + '\n');
}

// Requests from helpers. `reply(code, data)` answers them.
async function helper(req, at, read, reply) {
  const key = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
  const l = key && lenders.get(key);
  if (!l) return reply(401, { error: 'This helper is out of date.' });
  l.seen = Date.now();
  if (at === 'POST /lend/hello') {
    const given = JSON.parse(await read(req, 50e3)).models;
    const seen = new Set();
    l.models = (Array.isArray(given) ? given : []).filter((m) => usable(m?.name) && !seen.has(m.name) && seen.add(m.name)).slice(0, 30).map((m) => ({ name: m.name, size: Number(m.size) || 0 }));
    if (l.job) { l.job.fail(`${l.from}'s PC started again. Send that once more.`); l.job = null; }
    return reply(200, { from: l.from, count: l.models.length });
  }
  if (at === 'POST /lend/next') {
    l.wake?.(null);
    if (l.job) { l.job.fail(`${l.from}'s PC lost its place. Try again.`); l.job = null; } // asking for work means it has none
    const job = await new Promise((ok) => {
      const end = (j) => { if (l.wake === end) l.wake = null; clearTimeout(timer); req.socket.off('close', gone); ok(j); };
      const gone = () => end(null);
      const timer = setTimeout(end, HOLD, null);
      req.socket.once('close', gone);
      l.wake = end;
      hand(l);
    });
    l.seen = Date.now();
    return reply(200, job ? { id: job.id, body: job.body } : {});
  }
  if (at === 'POST /lend/part') {
    const lines = (await read(req, 500e3)).split('\n');
    const job = l.job;
    if (!job || req.headers['x-job'] !== job.id) return reply(200, { stop: true });
    for (const s of lines) if (s.trim()) take(job, s);
    if (req.headers['x-end'] === '1') { l.job = null; job.done(); }
    return reply(200, { stop: job.stopped });
  }
  if (at === 'POST /lend/bye') { drop(key); return reply(200, {}); }
  return reply(404, { error: 'Not found' });
}

module.exports = {
  program, list, ask, helper,
  lent: (name) => typeof name === 'string' && name.includes('@'),
  remove(from) { for (const [k, l] of lenders) if (l.from === from) drop(k); },
  clear() { for (const k of [...lenders.keys()]) drop(k); },
};
