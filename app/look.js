// Looking at a picture takes a model that needs most of the graphics card, so others get switched off for it.
// This remembers which were on, and puts them back once nobody has sent a picture for a minute.
const QUIET = Number(process.env.LOOK_QUIET) || 60e3;

module.exports = ({ models, turnOn }) => {
  let before = null; // models to put back, while a seeing model is only here for a moment
  let guest = null; // that model
  let busy = 0, timer = null, restoring = null;

  async function restore() {
    const back = before, name = guest;
    before = guest = null;
    try { await (await models.ask(name, '/api/generate', { model: name, keep_alive: 0, stream: false })).text(); } catch {}
    const now = await models.list();
    const on = new Set(now.running.map((m) => m.name));
    // Largest first: it needs the graphics card, and arriving last it would push the others out again.
    const next = now.installed.filter((m) => back.has(m.name) && !on.has(m.name)).sort((a, b) => b.size - a.size);
    // Ones that are still on step aside if something larger has to come back before them.
    const small = now.installed.filter((m) => back.has(m.name) && on.has(m.name) && next.some((n) => n.size > m.size));
    for (const m of small) await (await models.ask(m.name, '/api/generate', { model: m.name, keep_alive: 0, stream: false })).text().catch(() => {});
    for (const m of [...next, ...small].sort((a, b) => b.size - a.size)) await turnOn(m.name).catch(() => {});
  }

  const putBack = () => { restoring = restore().catch(() => {}).finally(() => { restoring = null; }); };

  return {
    // The model made for pictures if it is here (a big all-rounder that also sees would be far slower), else the largest that sees.
    seer: (list) => list.filter((m) => m.sees).sort((a, b) => /-vl/.test(b.name) - /-vl/.test(a.name) || b.size - a.size)[0]?.name || null,
    // Runs `job` with the seeing model, then tidies up.
    async run(name, job) {
      busy++;
      clearTimeout(timer);
      try {
        await restoring;
        if (!before) {
          const on = (await models.list()).running.map((m) => m.name);
          if (!on.includes(name) && !before) { before = new Set(on); guest = name; }
        }
        return await job();
      } finally {
        if (!--busy && before) timer = setTimeout(putBack, QUIET);
      }
    },
    // The team needs its models back right away.
    async done() {
      if (busy) return;
      clearTimeout(timer);
      if (before) putBack();
      await restoring;
    },
    // The person's own switches always win.
    switched(name, on) {
      if (!before) return;
      if (name === guest) { if (on) { clearTimeout(timer); before = guest = null; } }
      else if (on) before.add(name); else before.delete(name);
    },
  };
};
