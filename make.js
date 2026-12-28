// Builds the public website into dist/. Render runs this: `node make.js`
// The website is the same pages as the program, plus a download of the program itself.
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, 'app'), OUT = path.join(__dirname, 'dist');
const URL_ = process.env.RENDER_EXTERNAL_URL || process.argv[2];
if (!/^https?:\/\/[a-z0-9.:-]+$/i.test(URL_ || '')) throw new Error('The website address is missing. Render fills it in by itself.');
const PC = process.env.TEAMCHAT_PC || 'http://localhost:4600';
const read = (f) => fs.readFileSync(path.join(APP, f), 'utf8').replace(/\r\n/g, '\n');
const put = (f, data) => { const to = path.join(OUT, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, data); };
const swap = (text, ...pairs) => pairs.reduce((s, [a, b]) => { if (!s.includes(a)) throw new Error('Not found: ' + a); return s.replaceAll(a, () => b); }, text);

fs.rmSync(OUT, { recursive: true, force: true });
for (const f of ['app.js', 'builder.js', 'style.css', 'home.css', 'logo.svg']) put(f, fs.readFileSync(path.join(APP, 'public', f)));

put('chat/index.html', swap(read('public/index.html'), ['<body>', `<body data-pc="${PC}">`]));

const { FRAME } = require('./app/build');
const seal = FRAME['content-security-policy'].split('; ').filter((x) => !/^(sandbox|frame-ancestors)/.test(x)).join('; '); // these two only work as headers, see render.yaml
put('site-frame/index.html', swap(read('public/site-frame.html'), ['<meta charset="utf-8">', `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${seal}">`]));

put('index.html', swap(read('public/home.html'),
  ['href="/chat#team"', 'href="/chat/#team"'], ['href="/chat"', 'href="/chat/"'],
  ['<a href="#about">About</a>', '<a href="#about">About</a>\n    <a href="/#get">Download</a>'],
  ['They run on this PC with Ollama.', 'They run on your own PC with Ollama, not on this website.'],
  ['</section>\n</main>', `</section>
  <section id="get">
    <h2>Get it on your PC</h2>
    <p>It's free. The AI models run on your own Windows PC, so you only need to do this once. To use it on your phone or another computer, press Put online on your PC and type the code it gives you on this website.</p>
    <ol>
      <li>Install <a href="https://ollama.com/download">Ollama</a> and <a href="https://nodejs.org">Node.js</a>.</li>
      <li><a href="/team-chat.zip" download>Download Team chat</a>, then right-click it and choose Extract All.</li>
      <li>Open <strong>start.bat</strong> in the new folder. Windows may warn you, because it isn't from a known company.</li>
      <li>Press Allow to connect it to this website. If your browser asks to reach apps on your device, allow that too.</li>
    </ol>
    <a class="start" href="/team-chat.zip" download>Download Team chat</a>
  </section>
</main>`],
  ['</head>', `<style>#get { max-width: 1160px; margin: 0 auto; padding: 0 32px 120px; } #get p, #get ol { color: var(--soft); font-size: 20px; margin: 12px 0 0; } #get ol { padding-left: 1.3em; max-width: 720px; } #get li { margin-top: 12px; padding-left: 6px; } #get li a { color: #5eaaff; text-decoration: underline; } #get strong { color: var(--ink); } #get .start { font-size: 22px; padding: 14px 28px; border-radius: 14px; box-shadow: none; } @media (max-width: 760px) { #get { padding: 0 20px 80px; } }</style>\n</head>`]));

// The program, as a zip.
const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1; return n >>> 0; });
const crc = (b) => { let c = ~0; for (const x of b) c = (c >>> 8) ^ table[(c ^ x) & 255]; return ~c >>> 0; };
function zip(files) {
  const body = [], index = [];
  let at = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name), h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(0, 4); h.writeUInt16LE(0x21, 8); // plain, 1 Jan 1980
    h.writeUInt32LE(crc(data), 10); h.writeUInt32LE(data.length, 14); h.writeUInt32LE(data.length, 18); h.writeUInt16LE(n.length, 22);
    body.push(Buffer.from('PK\x03\x04'), h, n, data);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(at, 10);
    index.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), h, tail.subarray(0, 14), n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(index), end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4); end.writeUInt16LE(files.length, 6); end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...body, dir, Buffer.from('PK\x05\x06'), end]);
}
const files = [];
const walk = (dir) => { for (const e of fs.readdirSync(path.join(APP, dir), { withFileTypes: true })) { const f = dir ? `${dir}/${e.name}` : e.name; if (e.isDirectory()) walk(f); else files.push(['Team chat/' + f, f.endsWith('.bat') ? Buffer.from(read(f).replace(/\n/g, '\r\n')) : fs.readFileSync(path.join(APP, f))]); } };
walk('');
files.push(['Team chat/website.json', Buffer.from(JSON.stringify({ url: URL_ }))]);
put('team-chat.zip', zip(files));
console.log(`Built the website for ${URL_}`);
