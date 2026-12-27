// What the models are told when they build a website, and the seal around the preview.
const CDN = 'https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com https://cdn.tailwindcss.com';
const FRAME = { 'content-security-policy': `sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${CDN}; style-src 'unsafe-inline' https://fonts.googleapis.com ${CDN}; font-src https: data:; img-src https: data: blob:; media-src https: data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'` };

const system = () => `You build websites. Reply with one complete HTML file and nothing else, from <!DOCTYPE html> to </html>.
A good design is already loaded, so for a normal website your <style> holds ONLY the :root line with colours that suit the topic. Do not restyle header, nav, section, card, btn or footer. For a game or tool, also add just the CSS it needs.
Follow this structure and add more sections and cards where they fit:

<!DOCTYPE html>
<html lang="en">
<head>
<title>...</title>
<style>:root { --main: #hex; --bg: #hex; --text: #hex; --card: #hex; }</style>
</head>
<body>
<nav><strong>emoji and name</strong><a href="#id">...</a></nav>
<header class="hero"><h1>...</h1><p>...</p><a class="btn" href="#id">...</a></header>
<section id="..."><h2>...</h2><div class="grid"><div class="card"><h3>emoji and title</h3><p>...</p></div></div></section>
<footer>...</footer>
</body>
</html>

--main is a strong, colourful shade. Write real, specific text for the topic, never placeholders. Use emoji instead of image files. If something on the page needs to do something, add a <script> with complete, working JavaScript before </body>. The year is ${new Date().getFullYear()}.`;

const TOOL = /\b(game|calculator|timer|clock|counter|converter|app|to-?do|quiz|generator|tracker)\b/i;
const toolSystem = `You build small working web tools and games. Reply with one complete HTML file and nothing else, from <!DOCTYPE html> to </html>.
It has three parts:
1. In <head>: a <title> and one <style> with a :root line (--main, --bg, --text, --card colours) and the CSS for the layout. Buttons are already styled.
2. In <body>: one <main class="card"> in the middle of the page with a heading, the display or play area, and the controls. Put calculator keys in a grid of 4 columns.
3. Before </body>: one <script> with ALL the JavaScript. Write every function you use, complete, with no gaps. This part is required.
No menu, no banner, no footer. Think about what each button does and make sure it really works.`;

const OPTIONS = { num_ctx: 8192, num_predict: 4096, temperature: 0.4 };

// messages: just the request, or the current page followed by the change wanted.
function messages(request, page) {
  const ask = String(request || '').slice(0, 4000);
  const now = String(page || '').slice(0, 14000);
  return [{ role: 'system', content: TOOL.test(ask) && !now || /<main class="card"/.test(now) ? toolSystem : system() }, { role: 'user', content: now
    ? `This is the current page:\n\n${now}\n\nMake this change and keep everything else the same: ${ask}\n\nColours are set in :root. --main is the main colour, --bg the page background, --text the writing and --card the boxes. To change a colour, change its value there.\n\nReply with the whole updated HTML file.`
    : `Build this: ${ask}` }];
}
module.exports = { FRAME, OPTIONS, messages };
