// A short code that leads to the current Share online link, so nobody has to type the long one.
// Cloudflare gives out a new long address each time, but this PC's code stays the same. The address is left on ntfy.sh, a free
// message service, locked with a key made from the code. The website makes the same key from the code, so only people who have
// it can find or read the address. They still need the passcode.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');

const FILE = process.env.TEAMCHAT_CODE || path.join(os.homedir(), 'ModelSwitchboard', 'share-code.txt');
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789'; // none that look alike
const SHAPE = /^[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}$/;
const AGAIN = 4 * 3600e3; // ntfy.sh forgets after 12 hours

function mine() {
  try { const c = fs.readFileSync(FILE, 'utf8').trim(); if (SHAPE.test(c)) return c; } catch {}
  const c = Array.from({ length: 8 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('').replace(/^(.{4})/, '$1-');
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, c);
  return c;
}

let locks = null; // { code, topic, key }
async function lock() {
  const code = mine();
  if (locks?.code === code) return locks;
  const bits = await promisify(crypto.pbkdf2)(code, 'team chat share code', 300000, 64, 'sha256'); // the same sum is in public/app.js
  return locks = { code, topic: 'tc' + bits.subarray(32, 52).toString('hex'), key: bits.subarray(0, 32) };
}

// Leaves the address, or null when sharing stops. Gives back the code.
async function leave(url) {
  const { code, topic, key } = await lock();
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([iv, c.update(JSON.stringify({ url })), c.final(), c.getAuthTag()]).toString('base64');
  const res = await fetch('https://ntfy.sh/' + topic, { method: 'POST', body, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('The code could not be updated.');
  return code;
}

// Keeps the code pointing at the address until the returned function is called.
function keep(url, tell) {
  let timer, over = false;
  (async function go() {
    const code = await leave(url).catch(() => null);
    if (over) return;
    if (code) tell(code);
    timer = setTimeout(go, code ? AGAIN : 60e3);
    timer.unref();
  })();
  return () => { over = true; clearTimeout(timer); leave(null).catch(() => {}); };
}

module.exports = { keep, leave, mine };
