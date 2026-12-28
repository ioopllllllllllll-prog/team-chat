// Makes pictures and short videos with stable-diffusion.cpp, which runs on this PC.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const storage = require('./storage');

// Kept outside the website folder: the files are large, and moving the site shouldn't copy or lose them.
const ROOT = process.env.STUDIO_DIR || path.join(os.homedir(), 'ModelSwitchboard');
// Makers can also live on other drives, in whichever had the most space when they were downloaded.
const roots = () => [ROOT, ...storage.places().filter((p) => p.folder && p.drive !== storage.driveOf(ROOT)).map((p) => path.join(p.folder, 'makers'))];
const MADE = path.join(ROOT, 'made');
const { files: FILES, packs: PACKS } = JSON.parse(fs.readFileSync(process.env.MEDIA_CATALOG || path.join(__dirname, 'media.json'), 'utf8'));
const SPARE = 500e6; // never fill the disk completely
const BLOCKED = /\b(nudes?|nudity|naked|nsfw|porn\w*|sex|sexy|sexual\w*|topless|hentai|erotic\w*|genital\w*)\b/i;

module.exports = ({ models, turnOn }) => {
  const downloads = new Map(); // pack id -> { status, done, total, error, abort }
  const errors = {}; // make id -> message
  let job = null; // the one picture or video being made
  let paused = [];

  const inRoot = (root, key) => (FILES[key].kind === 'zip' ? path.join(root, 'engine', FILES[key].name + '.ok') : path.join(root, 'models', FILES[key].name));
  const target = (key) => roots().map((r) => inRoot(r, key)).find((f) => fs.existsSync(f));
  const have = (key) => !!target(key);
  const pack = (id) => {
    const p = PACKS.find((x) => x.id === id);
    if (!p) throw new Error('Unknown download.');
    return p;
  };
  const missing = (p) => p.files.filter((k) => !have(k));
  const ready = (id) => !missing(pack(id)).length;
  const makers = (kind) => PACKS.filter((p) => p.kind === kind && ready(p.id)).map((p) => p.id); // smartest first, as in media.json
  const sizeOf = (keys) => keys.reduce((n, k) => n + FILES[k].size, 0);

  async function hashFile(file) {
    const h = crypto.createHash('sha256');
    for await (const c of fs.createReadStream(file)) h.update(c);
    return h.digest('hex');
  }

  async function fetchFile(key, d, best) {
    const f = FILES[key];
    // Carry on with a half-finished file where it is, if that drive still has room.
    let root = best;
    for (const r of roots()) if (fs.existsSync(path.join(r, f.name + '.part')) && (await storage.freeOn(storage.driveOf(r))) > f.size + SPARE) root = r;
    const ENGINE = path.join(root, 'engine');
    fs.mkdirSync(path.join(root, 'models'), { recursive: true });
    const part = path.join(root, f.name + '.part');
    let start = fs.existsSync(part) ? fs.statSync(part).size : 0;
    const res = await fetch(f.url, { signal: d.abort.signal, headers: start ? { range: `bytes=${start}-` } : {} });
    if (res.status !== 416) { // 416 means the partial file was already complete
      if (!res.ok) throw new Error(`The download server answered ${res.status}. Try again later.`);
      if (res.status !== 206) start = 0;
      const base = d.done;
      let got = start;
      d.done = base + got;
      const out = await fs.promises.open(part, start ? 'a' : 'w');
      try {
        for await (const chunk of res.body) { await out.writeFile(chunk); got += chunk.length; d.done = base + got; }
      } finally { await out.close(); }
      d.done = base + f.size;
    } else d.done += f.size;

    d.status = 'Checking';
    if ((await hashFile(part)) !== f.sha256) {
      fs.unlinkSync(part);
      throw new Error('The downloaded file was damaged, so it was removed. Try again.');
    }
    if (f.kind === 'zip') {
      fs.rmSync(ENGINE, { recursive: true, force: true });
      fs.mkdirSync(ENGINE, { recursive: true });
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      await promisify(execFile)(tar, ['-xf', part, '-C', ENGINE]);
      fs.writeFileSync(inRoot(root, key), '');
      fs.unlinkSync(part);
    } else fs.renameSync(part, inRoot(root, key));
    d.status = 'Downloading';
  }

  async function install(id) {
    const p = pack(id);
    const running = [...downloads.values()].some((d) => !d.error);
    if (running) throw new Error('Another maker is still downloading. Wait for it to finish first.');
    const todo = missing(p);
    const home = storage.driveOf(ROOT);
    const { drive, folder, free } = await storage.choose(home);
    const root = drive === home || !folder ? ROOT : path.join(folder, 'makers');
    if (free != null && free < sizeOf(todo) + SPARE) throw new Error('Not enough free disk space.');
    const d = { status: 'Downloading', done: 0, total: sizeOf(todo), error: null, abort: new AbortController() };
    downloads.set(id, d);
    (async () => {
      for (const key of todo) await fetchFile(key, d, root);
      downloads.delete(id);
    })().catch((e) => {
      if (d.abort.signal.aborted) downloads.delete(id);
      else d.error = e.cause || e.message === 'terminated' ? 'The connection dropped. Try again to carry on from where it stopped.' : e.message;
    });
  }

  function cancelInstall(id) {
    downloads.get(id)?.abort.abort();
    downloads.delete(id);
  }

  function remove(id) {
    if (job) throw new Error('Wait until the current picture or video is finished.');
    const others = PACKS.filter((p) => p.id !== id && ready(p.id)).flatMap((p) => p.files);
    for (const k of pack(id).files) if (!others.includes(k) && have(k)) {
      if (FILES[k].kind === 'zip') fs.rmSync(path.dirname(target(k)), { recursive: true, force: true });
      else fs.rmSync(target(k), { force: true });
    }
  }

  function findEngine() {
    const ENGINE = path.dirname(target(PACKS.flatMap((p) => p.files).find((k) => FILES[k].kind === 'zip')));
    const hit = fs.readdirSync(ENGINE, { recursive: true }).find((f) => path.basename(f) === 'sd-cli.exe');
    if (!hit) throw new Error('The image engine is missing. Remove the maker and download it again.');
    return path.join(ENGINE, hit);
  }

  function recipe(maker, prompt, file) {
    const m = target;
    const common = ['-p', prompt, '-s', String(crypto.randomInt(2 ** 31)), '-o', file, '--offload-to-cpu', '--vae-tiling'];
    // The part that reads the description runs on the processor, because a small graphics card can't hold it as well.
    const smart = (model, vae, steps) => ({ steps, args: ['--diffusion-model', m(model), '--vae', m(vae), '--llm', m('qwen3'), '--backend', 'te=cpu',
      '--steps', String(steps), '--cfg-scale', '1', '-W', '768', '-H', '768', ...common] });
    if (maker === 'image-klein') return smart('klein', 'kleinvae', 4);
    if (maker === 'image-z') return smart('zimage', 'zvae', 8);
    if (maker === 'image') return { steps: 4, args: ['-m', m('sdturbo'), '--steps', '4', '--cfg-scale', '1', '-W', '512', '-H', '512', ...common] };
    return { steps: 20, args: ['-M', 'vid_gen', '--diffusion-model', m('wan'), '--t5xxl', m('umt5'), '--vae', m('wanvae'),
      '-n', 'blurry, static, low quality, distorted, text, watermark', '--cfg-scale', '6', '--sampling-method', 'euler', '--flow-shift', '3',
      '--steps', '20', '-W', '480', '-H', '272', '--video-frames', '33', '--fps', '16', '--backend', 'te=cpu', '--temporal-tiling', ...common] };
  }

  function start(kind, rawPrompt, wanted, mark = '') { // mark goes in front of the name, to tell visitors' pictures from the owner's
    if (!['image', 'video'].includes(kind)) throw new Error('Unknown kind.');
    const prompt = String(rawPrompt || '').replace(/\s+/g, ' ').replace(/^[\s-]+/, '').trim().slice(0, 600);
    if (!prompt) throw new Error(`Describe the ${kind} first.`);
    if (BLOCKED.test(prompt)) throw new Error("This site doesn't make sexual images. Try describing something else.");
    if (job) throw new Error('Something is already being made. Wait for it to finish.');
    const able = makers(kind);
    if (!able.length) throw new Error(`The ${kind} maker isn't downloaded yet.`);
    const maker = able.includes(wanted) ? wanted : able[0];
    const id = mark + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    job = { id, kind, maker, step: 0, steps: 0, started: Date.now(), child: null, cancelled: false };
    run(job, prompt).catch((e) => { errors[id] = e.message; }).finally(() => {
      job = null;
      const back = paused;
      paused = [];
      back.forEach((n) => turnOn(n).catch(() => {}));
    });
    return id;
  }

  async function run(j, prompt) {
    fs.mkdirSync(MADE, { recursive: true });
    const name = j.id + (j.kind === 'image' ? '.png' : '.webm');
    const temp = path.join(ROOT, name); // moved into place only once complete
    const { steps, args } = recipe(j.maker, prompt, temp);
    j.steps = steps;

    // A small graphics card can't hold a chat model as well, so switch those off until this is done.
    paused = (await models.list()).running.map((m) => m.name);
    for (const n of paused) await (await models.ask(n, '/api/generate', { model: n, keep_alive: 0, stream: false })).text();
    if (j.cancelled) throw new Error('Cancelled.');

    let tail = '';
    const code = await new Promise((resolve, reject) => {
      const fake = process.env.STUDIO_FAKE; // used only for testing
      const exe = fake ? process.execPath : findEngine();
      j.child = spawn(exe, fake ? [fake, ...args] : args, { cwd: ROOT, windowsHide: true });
      const read = (d) => {
        tail = (tail + d).slice(-4000);
        for (const m of String(d).matchAll(/(\d+)\/(\d+)/g)) if (+m[2] === steps && +m[1] <= steps) j.step = +m[1];
      };
      j.child.stdout.on('data', read);
      j.child.stderr.on('data', read);
      j.child.on('error', reject);
      j.child.on('close', resolve);
    });
    if (j.cancelled) { fs.rmSync(temp, { force: true }); throw new Error('Cancelled.'); }
    if (code !== 0 || !fs.existsSync(temp)) {
      fs.writeFileSync(path.join(ROOT, 'last-error.txt'), tail);
      throw new Error(/out of.{0,10}memory|OutOfDeviceMemory|failed to alloc/i.test(tail)
        ? 'Your graphics card ran out of memory. Close games and other apps, then try again.'
        : `The ${j.kind} could not be made. Details are in ${path.join(ROOT, 'last-error.txt')}`);
    }
    fs.renameSync(temp, path.join(MADE, name));
  }

  return {
    install, cancelInstall, remove, start,
    busy: () => !!job,
    ready: (kind) => makers(kind).length > 0,
    cancel(id) { if (job?.id === id) { job.cancelled = true; job.child?.kill(); } },
    stop() { job?.child?.kill(); },
    file: (name) => (/^[a-z0-9]+\.(png|webm)$/.test(name) ? path.join(MADE, name) : null),
    state: () => ({
      packs: PACKS.map((p) => {
        const d = downloads.get(p.id);
        const todo = missing(p);
        return { id: p.id, kind: p.kind, title: p.title, about: p.about, ready: !todo.length, size: sizeOf(todo.length ? todo : p.files), needs: sizeOf(todo) + SPARE,
          job: d && { status: d.status, done: d.done, total: d.total, error: d.error } };
      }),
      job: job && { id: job.id, kind: job.kind, maker: job.maker, step: job.step, steps: job.steps, started: job.started },
      made: fs.existsSync(MADE) ? fs.readdirSync(MADE) : [],
      errors, paused,
    }),
  };
};
