// Ollama keeps all its models in one folder. To use other drives too, each one gets its own small Ollama
// server, started and stopped by this website. The normal Ollama app and its models are left alone.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');
const storage = require('./storage');
const build = require('./build');

const MAIN_DIR = process.env.OLLAMA_MODELS || path.join(os.homedir(), '.ollama', 'models');
const main = { drive: storage.driveOf(MAIN_DIR), url: process.env.OLLAMA_URL || 'http://127.0.0.1:11434', up: true, main: true };
const others = new Map(); // drive -> library
let where = new Map(); // model name -> library

// So that every model can be on at once: the largest go on the graphics card until it is full, and the
// smaller ones, which stay quick without it, use the PC's normal memory. Unknown card: Ollama decides.
let card = 0; // bytes of graphics memory to fill
let offCard = new Set(); // models kept off the graphics card
execFile('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 10000 },
  (e, out) => { if (!e) card = (parseInt(out, 10) || 0) * 1048576 * 0.86; }); // the rest is for the screen and other programs
function share(installed) {
  const off = new Set();
  let left = card;
  // A model that sees pictures comes and goes (see look.js), so it gets the card when needed and no fixed place.
  if (card) for (const m of installed.filter((x) => !x.sees).sort((a, b) => b.size - a.size)) {
    const need = m.size + (/code/.test(m.name) ? 0.55e9 : 0.3e9); // the model plus its working space, larger for building websites
    if (need <= left) left -= need; else off.add(m.name);
  }
  return off;
}
// Has to be the same on every request, or Ollama loads the model again and turns others off to do it.
// A coding model on the graphics card always gets the room that building a website needs.
function placed(name, body) {
  if (!body || body.keep_alive === 0 || !('keep_alive' in body)) return body;
  const fixed = offCard.has(name) ? { num_gpu: 0 } : /code/.test(name) ? { num_ctx: build.OPTIONS.num_ctx } : {};
  return { ...body, options: { ...body.options, ...fixed } };
}

const exe = () => [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
  ...(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, 'ollama.exe'))].find((f) => fs.existsSync(f));

function libraryOn({ drive, folder }) {
  if (drive === main.drive) return main;
  if (!others.has(drive)) others.set(drive, { drive, dir: path.join(folder, 'ollama'), port: 11500 + drive.charCodeAt(0) - 65, up: false,
    url: `http://127.0.0.1:${11500 + drive.charCodeAt(0) - 65}` });
  return others.get(drive);
}

function call(lib, route, body, opts = {}) {
  return fetch(lib.url + route, {
    method: opts.method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: opts.signal,
  });
}

async function check(res) {
  if (res.ok) return res;
  const text = await res.text();
  let msg = text;
  try { msg = JSON.parse(text).error || text; } catch {}
  throw new Error(msg || `Ollama returned ${res.status}`);
}

const answers = (lib) => call(lib, '/api/version', null, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);

async function launch(lib) {
  if (await answers(lib)) return; // still running from last time
  const program = exe();
  if (!program) throw new Error('Ollama is not installed on this PC.');
  fs.mkdirSync(lib.dir, { recursive: true });
  // Vulkan works on every recent card. CUDA mode crashes when the NVIDIA driver is older than Ollama expects, as on this PC.
  const graphics = fs.existsSync(path.join(path.dirname(program), 'lib', 'ollama', 'vulkan')) ? { OLLAMA_LLM_LIBRARY: 'vulkan' } : {};
  const child = spawn(program, ['serve'], { windowsHide: true, stdio: 'ignore',
    // No limit on how many models are on: only memory decides. (Ollama normally stops at 3, and 0 would mean that too.)
    env: { ...graphics, OLLAMA_MAX_LOADED_MODELS: '9999', ...process.env, OLLAMA_HOST: `127.0.0.1:${lib.port}`, OLLAMA_MODELS: lib.dir } });
  lib.child = child;
  const gone = () => { if (lib.child === child) { lib.child = null; lib.up = false; } };
  child.on('error', gone);
  child.on('exit', gone);
  for (let i = 0; i < 80 && lib.child === child; i++) {
    if (await answers(lib)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Ollama could not start for drive ${lib.drive}`);
}

function ensure(lib) {
  if (lib.up) return Promise.resolve();
  lib.starting ||= launch(lib).then(() => { lib.up = true; lib.failed = 0; }, (e) => { lib.failed = Date.now(); throw e; })
    .finally(() => { lib.starting = null; });
  return lib.starting;
}

async function read(lib) {
  const signal = AbortSignal.timeout(5000);
  const [tags, ps] = await Promise.all(['/api/tags', '/api/ps'].map(async (r) => (await check(await call(lib, r, null, { signal }))).json()));
  return { lib, installed: tags.models || [], running: ps.models || [] };
}

// Everything installed and running, on every drive.
async function list() {
  await storage.ready;
  for (const p of storage.places()) if (p.folder && p.drive !== main.drive && fs.existsSync(path.join(p.folder, 'ollama', 'manifests'))) libraryOn(p);
  const missing = [];
  const all = await Promise.all([main, ...others.values()].map(async (lib) => {
    try {
      if (!lib.up) {
        if (Date.now() - (lib.failed || 0) < 30000) throw new Error('waiting before trying again');
        await ensure(lib);
      }
      return await read(lib);
    } catch {
      if (!lib.main) { lib.up = false; missing.push(lib.drive); }
      return { lib, installed: [], running: [], down: true };
    }
  }));
  const next = new Map(), installed = [], running = [];
  for (const { lib, installed: have, running: on } of all) {
    for (const m of have) if (!next.has(m.name)) { next.set(m.name, lib); installed.push({ name: m.name, size: m.size, drive: lib.drive, ...(m.capabilities ? { sees: m.capabilities.includes('vision') } : {}) }); }
    for (const m of on) if (next.get(m.name) === lib) running.push({ name: m.name, size: m.size, vram: m.size_vram });
  }
  where = next;
  offCard = share(installed);
  return { online: !all[0].down, installed, running, missing };
}

async function find(name) {
  if (!where.has(name)) await list();
  return where.get(name) || main;
}

module.exports = {
  check, list,
  async ask(name, route, body, opts) {
    const lib = await find(name);
    await ensure(lib);
    return check(await call(lib, route, placed(name, body), opts));
  },
  // A model that is already here stays on its drive; a new one goes to the roomiest.
  async pull(name, signal) {
    if (!where.has(name)) await list();
    const lib = where.get(name) || libraryOn(await storage.choose(main.drive));
    await ensure(lib);
    const res = await check(await call(lib, '/api/pull', { model: name }, { signal }));
    return { res, done: () => where.set(name, lib) };
  },
  stop() {
    for (const { child } of others.values()) if (child) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  },
};
