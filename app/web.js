// Looks things up for the models, using free services that need no account: Wikipedia, DuckDuckGo's
// instant answers and Open-Meteo weather. It can also read a web page whose address is in the question.
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

const AGENT = 'TeamChat/1.0 (personal local chat)';
const MAX_TEXT = 3200; // small models lose the thread with much more than this

const get = async (url) => {
  const res = await fetch(url, { headers: { 'user-agent': AGENT }, signal: AbortSignal.timeout(7000) });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
};
const wiki = (params) => get('https://en.wikipedia.org/w/api.php?' + new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params }));

/* ---------- reading a web page safely ---------- */
// Pages may only come from the public internet, never from this PC or the home network.
const inside = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) inside.addSubnet(ip, bits, 'ipv4');
const isPublic = (ip) => (net.isIP(ip) === 4 ? !inside.check(ip, 'ipv4') : /^[23]/.test(ip) && !/^(2002|2001:0?0?0?0?):/i.test(ip));
const lookup = (host, opts, done) => dns.lookup(host, { all: true }, (err, list) => {
  if (err) return done(err);
  if (!list.length || !list.every((a) => isPublic(a.address))) return done(new Error('That address is not on the public internet.'));
  if (opts.all) done(null, list); else done(null, list[0].address, list[0].family);
});

function open(address, hops = 0) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!/^https?:$/.test(url.protocol) || url.port || url.username || (net.isIP(host) && !isPublic(host))) return reject(new Error('That address is not allowed.'));
    const req = (url.protocol === 'https:' ? https : http).get(url, { lookup, agent: false, headers: { 'user-agent': AGENT, accept: 'text/html,text/plain', 'accept-encoding': 'identity' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.destroy();
        if (hops >= 4) return reject(new Error('Too many redirects.'));
        let next;
        try { next = new URL(res.headers.location, url).href; } catch (e) { return reject(e); }
        return open(next, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200 || !/^text\/(html|plain)/.test(res.headers['content-type'] || '')) { res.destroy(); return reject(new Error('That page could not be read.')); }
      let size = 0;
      const parts = [];
      const finish = () => resolve({ url: url.href, html: Buffer.concat(parts).toString('utf8') });
      res.on('data', (c) => { parts.push(c); if ((size += c.length) > 1.5e6) { finish(); res.destroy(); } });
      res.on('end', finish);
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('That page took too long.')), 8000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…' };
const decode = (t) => t.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] || all;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1);
  return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
});
async function page(address) {
  const { url, html } = await open(address);
  const title = decode(/<title[^>]*>([^<]*)/i.exec(html)?.[1] || '').trim() || new URL(url).hostname;
  const text = decode(html.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h\d|tr)>|<br[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  return { title, url, text: text.slice(0, MAX_TEXT) };
}

/* ---------- looking things up ---------- */
const FILLER = /\b(please|can|could|would|you|me|tell|about|search|look|up|google|find|out|check|the|web|internet|online|for|on|a|an|is|are|was|were|do|does|did|what|what's|whats|who|who's|whos|when|where|which|how|why|of|in|to|and|it|its|this|that|there|right|now|today|currently|i|want|know|give|info|information)\b/gi;
const keywords = (t) => t.replace(/[’']s\b/g, '').replace(/[?!.,;:"()]/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);

async function encyclopedia(words) {
  const r = await wiki({ generator: 'search', gsrsearch: words, gsrlimit: '3', prop: 'extracts|info', inprop: 'url', exintro: '1', explaintext: '1', exchars: '1000', exlimit: '3' });
  return (r.query?.pages || []).filter((p) => p.extract).sort((a, b) => a.index - b.index).map((p) => ({ title: p.title, url: p.fullurl, text: p.extract }));
}

async function instant(words) {
  const r = await get('https://api.duckduckgo.com/?' + new URLSearchParams({ q: words, format: 'json', no_html: '1', skip_disambig: '1' }));
  const text = typeof r.Answer === 'string' && r.Answer ? r.Answer : r.AbstractSource === 'Wikipedia' ? '' : r.AbstractText;
  return text ? [{ title: r.Heading || 'DuckDuckGo', url: r.AbstractURL || 'https://duckduckgo.com/?' + new URLSearchParams({ q: words }), text }] : [];
}

// Wikipedia's daily summary of world news.
async function news() {
  const days = [0, 1, 2].map((n) => new Date(Date.now() - n * 864e5));
  const found = await Promise.all(days.map(async (d) => {
    const name = `Portal:Current events/${d.getUTCFullYear()} ${d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })} ${d.getUTCDate()}`;
    const r = await wiki({ titles: name, prop: 'revisions', rvprop: 'content', rvslots: 'main' });
    const raw = r.query?.pages?.[0]?.revisions?.[0]?.slots?.main?.content || '';
    const text = raw.replace(/<!--[\s\S]*?-->/g, '').replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/\[https?:[^\]]*\]/g, '').replace(/\{\{[^{}]*\}\}/g, '').replace(/'{2,}/g, '')
      .split('\n').filter((l) => /^\*+/.test(l) && l.length > 70).map((l) => l.replace(/^\*+\s*/, '- ').trim().slice(0, 260)).slice(0, 7).join('\n');
    return text && { title: `News, ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })}`, url: 'https://en.wikipedia.org/wiki/' + encodeURI(name.replace(/ /g, '_')), text };
  }));
  return found.filter(Boolean).slice(0, 2);
}

const SKY = { 0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'fog', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers', 82: 'heavy showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorms', 96: 'thunderstorms with hail', 99: 'thunderstorms with hail' };
async function weather(text) {
  const place = /\b(?:in|for|at|near)\s+([\p{L}][\p{L} .'-]{1,50}?)(?=\s+(?:today|tomorrow|tonight|now|right now|this|next|on|like)\b|[?!.,]|$)/iu.exec(text)?.[1];
  if (!place) return [{ title: 'Weather', url: null, text: 'No place was given. Ask the user which city they mean.' }];
  const spot = (await get('https://geocoding-api.open-meteo.com/v1/search?' + new URLSearchParams({ name: place, count: '1' }))).results?.[0];
  if (!spot) return [];
  const w = await get('https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({ latitude: spot.latitude, longitude: spot.longitude, timezone: 'auto', forecast_days: '3',
    current: 'temperature_2m,weather_code,wind_speed_10m', daily: 'temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max' }));
  const deg = (c) => `${Math.round(c)}°C (${Math.round(c * 1.8 + 32)}°F)`;
  const days = w.daily.time.map((d, i) => `${['Today', 'Tomorrow', 'The day after'][i]} (${d}): ${SKY[w.daily.weather_code[i]] || 'mixed'}, low ${deg(w.daily.temperature_2m_min[i])}, high ${deg(w.daily.temperature_2m_max[i])}, ${w.daily.precipitation_probability_max[i]}% chance of rain or snow.`);
  return [{ title: `Weather in ${spot.name}, ${spot.admin1 || spot.country}`, url: 'https://open-meteo.com/',
    text: `Now: ${SKY[w.current.weather_code] || 'mixed'}, ${deg(w.current.temperature_2m)}, wind ${Math.round(w.current.wind_speed_10m)} km/h.\n${days.join('\n')}` }];
}

const LINK = /https?:\/\/[^\s<>"')\]]+/gi;
const FORCE = /\b(search|look (it |this |that )?up|google|internet|online)\b/i;

// Most messages (chat, maths, code, stories) are better answered without a pile of web text.
function wanted(text) {
  if (text.match(LINK) || FORCE.test(text)) return true;
  if (/\b(html|css|code|script|python|javascript|function|poem|story|joke|essay|email|letter|rewrite|translate|summari[sz]e)\b/i.test(text)) return false;
  if (/\b(are|do|can|could|will|would) you\b|\byour?\b|\bmyself\b|\bmy\b/i.test(text) && !/\b(news|weather|latest)\b/i.test(text)) return false;
  if ((text.replace(/\b(19|20)\d\d\b/g, '').match(/\d+/g) || []).length > 1) return false; // a sum, most likely
  return /\b(who|when|where|which|whose|latest|news|headlines|today|tonight|tomorrow|current(ly)?|recent(ly)?|weather|forecast|price|population|president|won|winner|released?|20[2-9]\d)\b/i.test(text)
    || /\bwhat('s|s)?\b.{0,12}\b(is|are|was|were|happened|happening|date|day|time|the|a|an)\b/i.test(text) || /\bwhat's\b/i.test(text)
    || /\bhow (many|much|old|tall|far|big|long|high|deep|fast)\b/i.test(text) || /\btell me about\b/i.test(text);
}

async function find(rawText, rawBefore) {
  const text = String(rawText || '').slice(0, 2000);
  const before = String(rawBefore || '').slice(0, 500);
  if (!wanted(text)) return null;
  const quiet = (p) => p.catch(() => []);
  const links = (text.match(LINK) || []).slice(0, 2).map((l) => l.replace(/[.,;:!?]+$/, ''));
  let sources;
  if (links.length) sources = await Promise.all(links.map((l) => page(l).catch((e) => ({ title: l, url: l, text: `This page could not be opened: ${e.message}` }))));
  else if (/\b(weather|forecast|temperature)\b/i.test(text)) sources = await quiet(weather(text));
  else {
    // "How old is he?" only makes sense together with the question before it.
    const words = keywords((/\b(he|she|they|him|her|them|his|their|it|its)\b/i.test(text) && before ? before + ' ' : '') + text);
    const general = /\b(news|headlines|happening|happened)\b/i.test(text);
    const about = words.replace(/\b(latest|recent|news|headlines|happening|happened|world|day|date|time)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    sources = (await Promise.all([general ? quiet(news()) : [], about ? quiet(instant(words)) : [], about ? quiet(encyclopedia(words)) : []])).flat();
  }
  let room = MAX_TEXT;
  sources = sources.map((s) => { const t = s.text.slice(0, Math.max(0, room)); room -= t.length; return { ...s, text: t }; }).filter((s) => s.text);
  const now = new Date().toLocaleString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return { sources, now };
}

module.exports = { find, wanted, page };
