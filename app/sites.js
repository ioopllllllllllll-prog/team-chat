// Websites that may use Team chat on this PC, such as your own copy on Render.
// Nothing can connect by itself: the person has to press Allow on a page that only this PC serves.
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = process.env.TEAMCHAT_SITES || path.join(os.homedir(), 'ModelSwitchboard', 'websites.json');
let sites = [];
try { sites = JSON.parse(fs.readFileSync(FILE, 'utf8')).filter((s) => clean(s) === s); } catch {}
let parcel = null; // { site, data, until }: chats on their way from the old address to the website

// The plain https address of a website, or null.
function clean(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || (process.env.TEAMCHAT_TEST && u.hostname === 'localhost')) return u.origin;
  } catch {}
  return null;
}
function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(sites));
}

const page = (site) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect a website | Team chat</title><link rel="icon" href="/logo.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#01060f;color:#f5f8ff;font:17px/1.5 "Segoe UI",system-ui,sans-serif}main{width:min(460px,88vw);padding:32px 0}h1{margin:14px 0 8px;font-size:28px;line-height:1.2}p{color:#aab6cc;margin:0 0 16px}b{color:#fff;overflow-wrap:anywhere}button{font:inherit;font-weight:600;color:inherit;padding:11px 18px;border-radius:11px;border:2px solid #1b7bff;background:#03112f;cursor:pointer}.go{background:#0869f5}.row{display:flex;gap:10px;flex-wrap:wrap}li{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0 0 10px;overflow-wrap:anywhere}ul{padding:0}:focus-visible{outline:2px solid #5eaaff;outline-offset:2px}a{color:#8cc4ff}</style></head>
<body><main><img src="/logo.svg" alt="" width="100" height="72">${site ? `
<h1>Connect this website to your PC?</h1>
<p><b>${site}</b></p>
<p>It will be able to do everything Team chat does on this PC: chat, download and delete models, and share online. Only allow a website you trust.</p>
<p>${sites.includes(site) ? 'It is already connected.' : 'Your saved chats will be copied to it, in this browser only.'}</p>
<div class="row"><button class="go" id="yes">Allow</button><button id="no">Don't allow</button></div>` : `
<h1>Connected websites</h1>
${sites.length ? `<p>These can use Team chat on this PC.</p><ul>${sites.map((s) => `<li><b>${s}</b><button data-site="${s}">Disconnect</button></li>`).join('')}</ul>` : '<p>No website can use Team chat on this PC.</p>'}
<p><a href="/chat">Back to the chat</a></p>`}
<p id="bad" role="alert"></p></main>
<script>
const site = ${JSON.stringify(site)};
const send = async (route, body) => { const r = await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error((await r.json()).error); };
const on = (id, fn) => document.getElementById(id)?.addEventListener('click', () => fn().catch((e) => { document.getElementById('bad').textContent = e.message; }));
on('yes', async () => { await send('/api/connect', { site, data: Object.fromEntries(['chats', 'selected', 'team', 'web'].map((k) => [k, localStorage.getItem(k)])) }); location.href = site + '/chat/'; });
on('no', async () => { location.href = '/chat'; });
document.querySelectorAll('[data-site]').forEach((b) => b.addEventListener('click', () => send('/api/disconnect', { site: b.dataset.site }).then(() => location.reload())));
</script></body></html>`;

module.exports = {
  page: (url) => page(url ? clean(url) : null),
  allowed: (origin) => sites.includes(origin),
  count: () => sites.length,
  first: () => sites[0] || null,
  connect(url, data) {
    const site = clean(url);
    if (!site) throw new Error('That is not a website address.');
    if (!sites.includes(site)) { sites.push(site); save(); }
    parcel = { site, data: data || {}, until: Date.now() + 5 * 60e3 };
  },
  disconnect(site) { sites = sites.filter((s) => s !== site); parcel = null; save(); },
  // The website collects the chats once.
  collect(site) {
    const p = parcel;
    if (!p || p.site !== site) return {};
    parcel = null;
    return p.until > Date.now() ? p.data : {};
  },
  clean,
};
