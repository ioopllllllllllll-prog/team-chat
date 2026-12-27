// The website builder: the page appears beside the chat while the model is still writing it.
let siteMsg = null; // the chat message whose website is showing
let sent = ''; // how much of the page the preview already has
let frameReady = null;

// A good-looking starting point, so even small models make tidy pages. ":where" lets the page's own styles win.
const BASE = `<meta name="viewport" content="width=device-width, initial-scale=1"><style>
:where(:root){--main:#2563eb;--bg:#ffffff;--text:#1c2333;--card:#f3f5fa}
:where(*){box-sizing:border-box}
:where(html){scroll-behavior:smooth}
:where(body){margin:0;background:var(--bg);color:var(--text);font:17px/1.6 "Segoe UI",system-ui,sans-serif}
:where(h1){font-size:clamp(2.1rem,6vw,3.6rem);line-height:1.1;margin:0 0 .4em}
:where(h2){font-size:clamp(1.5rem,4vw,2.2rem);line-height:1.2;margin:0 0 .6em}
:where(h3){margin:0 0 .3em}
:where(nav){display:flex;flex-wrap:wrap;gap:8px 24px;align-items:center;padding:16px max(20px,calc(50% - 540px))}
:where(nav ul){display:flex;flex-wrap:wrap;gap:8px 24px;list-style:none;margin:0;padding:0}
:where(nav a){color:inherit;text-decoration:none;font-weight:600}
:where(.hero){background:var(--main);color:#fff;text-align:center;padding:84px 20px}
:where(section){padding:56px max(20px,calc(50% - 540px))}
:where(.grid){display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:20px}
:where(.card){background:var(--card);border-radius:14px;padding:24px}
:where(.btn,button){display:inline-block;background:var(--main);color:#fff;border:0;border-radius:10px;padding:12px 22px;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
:where(.hero .btn,.hero button){background:#fff;color:#1c2333}
:where(input,textarea,select){font:inherit;padding:11px 13px;border:1px solid #8a94a8;border-radius:10px;width:100%;max-width:460px}
:where(form){display:grid;gap:12px;justify-items:start}
:where(img){max-width:100%;height:auto}
:where(footer){text-align:center;padding:32px 20px;background:var(--card)}
:where(main.card){max-width:460px;margin:32px auto;text-align:center}
:where(.card){box-shadow:0 2px 14px #0000001a}
</style><script>
// Makes any text readable that would otherwise blend into its background.
(()=>{const rgb=c=>(c.match(/[\\d.]+/g)||[]).map(Number),lum=c=>{const[r,g,b]=c.map(v=>(v/=255)<=.04045?v/12.92:((v+.055)/1.055)**2.4);return .2126*r+.7152*g+.0722*b};
const fix=()=>{if(!document.body)return;for(const e of document.body.querySelectorAll('*')){if(![...e.childNodes].some(n=>n.nodeType===3&&n.data.trim()))continue;let p=e,bg=null;for(;p;p=p.parentElement){const s=getComputedStyle(p);if(s.backgroundImage!=='none')break;const c=rgb(s.backgroundColor);if(c.length===3||c[3]>.6){bg=c;break}}if(!p)bg=[255,255,255];if(!bg)continue;const b=lum(bg.slice(0,3)),t=lum(rgb(getComputedStyle(e).color).slice(0,3));if((Math.max(b,t)+.05)/(Math.min(b,t)+.05)<3)e.style.color=b>.3?'#14181f':'#ffffff'}};
const timer=setInterval(fix,300);addEventListener('load',()=>{clearInterval(timer);fix()})})();
</script>`;

const currentSite = () => (siteMsg?.site?.html ? siteMsg.site : null);

// Pulls the HTML out of what the model wrote, which may have chatter or code fences around it.
function pageFrom(text, done) {
  const start = text.search(/<!doctype html|<html[\s>]/i);
  if (start < 0) return done && /<(body|div|section|header|main|h1)[\s>]/i.test(text) ? '<!DOCTYPE html><html><head></head><body>' + text.replace(/^[\s\S]*?```(?:html)?\n|```[\s\S]*$/g, '') + '</body></html>' : '';
  let html = text.slice(start);
  const end = html.search(/<\/html>/i);
  if (end >= 0) return html.slice(0, end + 7);
  return html.replace(/\n```[\s\S]*$/, '').replace(/\n?`{1,2}$/, '');
}
// Adds the starting styles. While writing, waits until the place for them has arrived.
function dressed(html, done) {
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (h) => h + BASE);
  if (/<body[\s>]/i.test(html)) return html.replace(/<body[\s>]/i, (b) => '<head>' + BASE + '</head>' + b);
  return done ? BASE + html : '';
}

const tell = (type, html) => $('siteFrame').contentWindow.postMessage({ type, html }, '*');
function freshFrame() {
  sent = '';
  const f = $('siteFrame');
  // Wait for the preview page itself to say it is there; a "load" could be left over from the page before it.
  const mine = new Promise((r) => {
    const heard = (e) => { if (e.source === f.contentWindow && e.data === 'ready') { removeEventListener('message', heard); r(); } };
    addEventListener('message', heard);
  });
  f.src = PC ? '/site-frame/index.html' : '/site-frame';
  frameReady = mine.then(() => { if (frameReady === ready) tell('open'); });
  const ready = frameReady;
  return ready;
}
async function showPage(html) {
  const ready = freshFrame();
  await ready;
  if (frameReady !== ready) return; // another page took over
  sent = dressed(html, true);
  tell('write', sent);
  tell('close');
}

function setView(code) {
  $('siteView').setAttribute('aria-pressed', !code);
  $('siteCode').setAttribute('aria-pressed', code);
  $('siteText').hidden = !code;
  $('siteBody').classList.toggle('editing', code);
}
function siteStatus() {
  const site = siteMsg?.site;
  const live = reply?.site && reply.msg === siteMsg;
  $('siteEmpty').hidden = !!site;
  $('siteStatus').textContent = live ? (site.live ? `${title(site.by)} is writing it…` : `${title(site.by)} is planning…`) : site?.html ? 'Ready' : '';
  $('siteSave').disabled = live || !site?.html;
  $('siteText').readOnly = live || !site?.html;
}
function openSite(msg) {
  siteOpen = true;
  document.body.classList.add('building');
  siteMsg = msg || null;
  setView(false);
  $('siteText').value = msg?.site?.html || '';
  siteStatus();
  renderHead();
}
function closeSite() {
  if (!siteOpen) return;
  siteOpen = false;
  siteMsg = null;
  document.body.classList.remove('building');
  if (reply?.site) reply.abort.abort();
  $('siteFrame').src = 'about:blank';
  if (state) renderHead();
}

// Runs as each piece arrives: passes only the new part to the preview, so the page grows without flickering.
function paintSite() {
  const { msg, into } = reply;
  const html = pageFrom(into.content);
  const first = html && !msg.site.live;
  if (html) msg.site.live = true;
  if (first) siteStatus();
  const code = $('siteText');
  const stick = code.scrollHeight - code.scrollTop - code.clientHeight < 60;
  code.value = html;
  if (stick) code.scrollTop = code.scrollHeight;
  const page = dressed(html);
  if (reply.frameUp && page.length > sent.length && page.startsWith(sent)) { tell('write', page.slice(sent.length)); sent = page; }
}

function siteBubble(m, live) {
  const box = el('div', { className: 'bot' });
  if (live) {
    const lines = m.site.live ? pageFrom(reply.into.content).split('\n').length : 0;
    box.append(el('p', { className: 'wait', textContent: lines ? `Building your website… ${lines} lines so far` : 'Planning your website…' }));
    return box;
  }
  box.append(el('p', { textContent: m.content }));
  if (m.site.html) box.append(el('button', { className: 'openSite', textContent: m === siteMsg && document.body.classList.contains('building') ? 'Showing now' : 'Open this version', disabled: m === siteMsg && document.body.classList.contains('building'), onclick: () => { openSite(m); showPage(m.site.html); renderChat(); } }));
  if (m.site.broken) box.append(el('p', { className: 'sub', textContent: "Some buttons don't work yet." }), el('button', { textContent: 'Fix the buttons', disabled: !!reply, onclick: () => { openSite(m); buildSite('Make the buttons work', `Every button must work. These JavaScript functions are used but missing: ${m.site.broken}. Write them all, complete and working, in one <script> before </body>.`); } }));
  return box;
}

// Small models often miss colour changes, so work those out here: "make the main colour purple" is --main.
const SHADES = { purple: '#7c3aed', red: '#dc2626', blue: '#2563eb', green: '#15803d', orange: '#ea580c', yellow: '#facc15', pink: '#db2777', teal: '#0f766e', brown: '#7c4a21', gold: '#d4a017', black: '#111318', gray: '#64748b', grey: '#64748b' };
function colourChange(text) {
  if (!/\b(colou?rs?|theme|background|make (it|the (site|page|website|header|top|banner|buttons?|text|cards?|boxes)))\b/i.test(text)) return null;
  const words = text.toLowerCase().match(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|[a-z]+/g) || [];
  const found = words.filter((w) => SHADES[w] || (w !== 'transparent' && w !== 'inherit' && w !== 'initial' && w !== 'unset' && w !== 'revert' && CSS.supports('color', w)));
  if (found.length !== 1) return null; // none, or too many to be sure which goes where
  const name = /\bbackground\b/i.test(text) ? 'bg' : /\b(text|writing|font)\b/i.test(text) ? 'text' : /\b(cards?|boxes)\b/i.test(text) ? 'card' : 'main';
  return { name, value: (name === 'main' || name === 'text') && SHADES[found[0]] || found[0] };
}
const recolour = (html, c) => (!c || !html ? html : new RegExp('--' + c.name + '\\s*:').test(html)
  ? html.replace(new RegExp('(--' + c.name + '\\s*:\\s*)[^;}]+'), (all, start) => start + c.value)
  : html.replace(/<\/head>/i, `<style>:root { --${c.name}: ${c.value}; }</style>\n</head>`));

// Removes "..." left over from the outline the model was given.
const tidy = (html) => html.replace(/[ \t]*<(a|p|footer|h[1-6]|li|script)\b[^>]*>\s*(\.{3}|…)\s*<\/\1>\n?/gi, '');

// Buttons that call a function nobody wrote.
function missing(html) {
  const code = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
  const used = [...html.matchAll(/\son[a-z]+\s*=\s*["']\s*(?:return\s+)?([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
  return [...new Set(used)].filter((n) => !(n in window && /^(alert|confirm|prompt|scrollTo|print)$/.test(n)) && !/^(if|for|while)$/.test(n) && !new RegExp('(function\\s+|\\b(?:const|let|var|window\\.)\\s*)' + n.replace(/\$/g, '\\$') + '\\b').test(code));
}

function asksForSite(text) {
  return /\b(make|build|create|design|code|write|generate|need|want)\b[^.?!]{0,60}\b(web ?sites?|web ?pages?|landing page|home ?page|web ?app|html (page|file)|game|calculator)\b/i.test(text)
    && !/\b(ideas?|names?|how (do|to|can)|picture|image|video|story|list)\b/i.test(text);
}

// "Make a website for…" starts a new one, even while another is open. "Make the website blue" changes the open one.
const asksForNew = (text) => asksForSite(text) && /\b(make|build|create|design|code|write|generate|need|want)( me| us)? (an?|another|my)\b/i.test(text) && !/\b(it|this|that|section|button|add)\b/i.test(text);

// The strongest coding model that is on does the building; otherwise the one being chatted with.
function builder() {
  if (lentBy(selected)) return selected; // the person picked a friend's model on purpose
  const on = [...state.installed].filter((m) => isOn(m.name)).sort((a, b) => b.size - a.size).map((m) => m.name);
  const coder = !GUEST && [...state.installed].sort((a, b) => b.size - a.size).find((m) => /code/.test(m.name))?.name; // may be off for the moment
  return on.find((n) => /code/.test(n)) || coder || (selected === TEAM ? on[0] || team().at(-1) : selected);
}

async function buildSite(text, request = text) {
  const model = selected;
  const before = asksForNew(text) ? null : currentSite();
  const colour = before && colourChange(text);
  const by = builder();
  const history = (chats[model] ||= []);
  const msg = { role: 'assistant', content: '', thinking: '', site: { by } };
  history.push({ role: 'user', content: text }, msg);
  const into = { content: '', thinking: '' };
  const me = reply = { model, msg, members: [by], abort: new AbortController(), site: true, into };
  openSite(msg);
  freshFrame().then(() => { me.frameUp = true; });
  $('input').value = ''; grow(); showError(); renderChat();

  let failed = null, stopped = false;
  try { await stream({ model: by, messages: [], build: { request, page: recolour(before?.html, colour) }, brief: !isOn(by) }, into); }
  catch (e) { if (e.name === 'AbortError') stopped = true; else failed = e.message; }
  await frameReady;
  reply = null;

  const html = recolour(tidy(pageFrom(into.content, true)), colour);
  const whole = /<\/html>/i.test(html);
  delete msg.site.live;
  if (html && !stopped) {
    msg.site.html = whole ? html : html + (/<style[^>]*>(?![\s\S]*<\/style>)/i.test(html) ? '</style>' : '') + (/<script[^>]*>(?![\s\S]*<\/script>)/i.test(html) ? '</script>' : '') + '</body></html>';
    const lost = missing(msg.site.html);
    if (lost.length) msg.site.broken = lost.join(', ');
    const name = /<title[^>]*>([^<]{1,80})/i.exec(html)?.[1].trim();
    msg.content = `${before ? 'Updated' : 'Built'} your website${name ? `, "${name}"` : ''}. Tell me what to change.${before || /<script\b/i.test(html) || lost.length ? '' : ' Check details like prices and contact info, because the AI may have made them up.'}${whole ? '' : ' It ran out of room before the end, so something may be missing.'}`;
  } else {
    msg.content = stopped ? 'Stopped before the website was finished.' : failed ? `The website could not be built: ${failed}` : `${title(by)} didn't write a website this time. Try again, or describe it differently.`;
  }
  saveChats();
  if (selected !== model) return renderHead();
  if (siteOpen) {
    if (msg.site.html) {
      siteMsg = msg;
      const page = dressed(msg.site.html, true);
      $('siteText').value = msg.site.html;
      if (sent && page.startsWith(sent)) { tell('write', page.slice(sent.length)); tell('close'); sent = page; } else showPage(msg.site.html);
    } else { // keep the last good version on screen
      siteMsg = before ? history.findLast((m) => m.site === before) : null;
      if (!before) $('siteFrame').src = 'about:blank';
      if (before) { showPage(before.html); $('siteText').value = before.html; }
    }
  }
  renderChat();
  siteStatus();
}

$('makeSite').addEventListener('click', () => {
  const text = $('input').value.trim();
  if (text) return buildSite(text);
  const last = chats[selected]?.findLast((m) => m.site?.html);
  openSite(last);
  if (last) showPage(last.site.html);
  renderChat();
  $('input').focus();
});
$('siteView').addEventListener('click', () => setView(false));
$('siteCode').addEventListener('click', () => setView(true));
// Typing in the code changes the website straight away.
let typing = 0;
$('siteText').addEventListener('input', () => {
  const site = currentSite();
  if (!site || reply) return;
  site.html = $('siteText').value;
  delete site.broken;
  $('siteStatus').textContent = 'Saving…';
  clearTimeout(typing);
  typing = setTimeout(() => {
    saveChats();
    if (currentSite() !== site || reply) return;
    showPage(site.html);
    $('siteStatus').textContent = 'Saved';
  }, 500);
});
$('siteText').addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || e.shiftKey || e.target.readOnly) return; // Tab indents; Escape first lets the keyboard move on
  if (e.target.dataset.leave) return;
  e.preventDefault();
  document.execCommand('insertText', false, '  ');
});
$('siteText').addEventListener('keyup', (e) => { if (e.key === 'Escape') e.target.dataset.leave = 1; else if (e.key !== 'Tab') delete e.target.dataset.leave; });

// Drag the edge (or use the arrow keys on it) to share the space differently.
function setSplit(percent, keep) {
  const p = Math.min(75, Math.max(20, percent || 36));
  document.body.style.setProperty('--chat', p + '%');
  $('siteDrag').setAttribute('aria-valuenow', Math.round(p));
  if (keep) localStorage.setItem('split', p);
  return p;
}
let split = setSplit(+localStorage.getItem('split'));
$('siteDrag').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  e.target.setPointerCapture(e.pointerId);
  document.body.classList.add('dragging'); // otherwise the preview would swallow the mouse
});
$('siteDrag').addEventListener('pointermove', (e) => { if (document.body.classList.contains('dragging')) split = setSplit(e.clientX / innerWidth * 100); });
for (const end of ['pointerup', 'pointercancel']) $('siteDrag').addEventListener(end, () => { document.body.classList.remove('dragging'); setSplit(split, true); });
$('siteDrag').addEventListener('keydown', (e) => {
  const step = { ArrowLeft: -3, ArrowRight: 3 }[e.key];
  if (step) { e.preventDefault(); split = setSplit(split + step, true); }
});

$('siteClose').addEventListener('click', () => { closeSite(); renderChat(); });
$('siteBack').addEventListener('click', () => { document.body.classList.remove('building'); renderChat(); }); // phones: back to the chat, still building
$('siteSave').addEventListener('click', () => {
  const site = currentSite();
  if (!site) return;
  const name = (/<title[^>]*>([^<]{1,60})/i.exec(site.html)?.[1] || 'my website').replace(/[^\w -]+/g, '').trim() || 'my website';
  const url = URL.createObjectURL(new Blob([dressed(site.html, true)], { type: 'text/html' }));
  el('a', { href: url, download: name + '.html' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});
