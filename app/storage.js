// Finds the built-in drives and picks the one with the most free space.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const driveOf = (p) => path.parse(path.resolve(p)).root.slice(0, 2).toUpperCase();
const HOME = driveOf(require('os').homedir());
const unusable = new Set(); // drives that refused to let us save

// USB drives are left out: models on them would vanish when unplugged. FAT32 is left out because it can't hold files over 4 GB.
const FIND = `$usb = @(Get-Disk | Where-Object BusType -eq 'USB' | Get-Partition | ForEach-Object DriveLetter)
Get-Volume | Where-Object { $_.DriveType -eq 'Fixed' -and $_.DriveLetter -and $_.FileSystem -in 'NTFS','ReFS','exFAT' -and $usb -notcontains $_.DriveLetter } | ForEach-Object { "$($_.DriveLetter):" }`;

let places = [{ drive: HOME }];
const ready = new Promise((resolve) => {
  // For testing: a list like [{"drive":"E:","folder":"E:\\\\Test"}]
  if (process.env.TEAMCHAT_DRIVES) { places = JSON.parse(process.env.TEAMCHAT_DRIVES); return resolve(); }
  if (process.platform !== 'win32') return resolve();
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', FIND], { windowsHide: true, timeout: 30000 }, (err, out) => {
    const found = String(out || '').match(/^[A-Z]:/gm) || [];
    places = [...new Set([HOME, ...found])].map((drive) => ({ drive, folder: drive + '\\TeamChat' }));
    resolve();
  });
});

async function freeOn(drive) {
  try { const s = await fs.promises.statfs(drive + '\\'); return s.bavail * s.bsize; } catch { return null; }
}

async function best() {
  await ready;
  const all = await Promise.all(places.filter((p) => !unusable.has(p.drive)).map(async (p) => ({ ...p, free: await freeOn(p.drive) })));
  return all.filter((p) => p.free != null).sort((a, b) => b.free - a.free)[0] || { drive: HOME, free: null };
}

// Like best(), but proves we can really save there. `home` is the drive that already has a folder of its own.
async function choose(home) {
  for (;;) {
    const p = await best();
    if (p.drive === home || !p.folder) return p;
    try {
      fs.mkdirSync(p.folder, { recursive: true });
      const probe = path.join(p.folder, '.write-test');
      fs.writeFileSync(probe, '');
      fs.unlinkSync(probe);
      return p;
    } catch { unusable.add(p.drive); }
  }
}

module.exports = { ready, best, choose, driveOf, freeOn, places: () => places };
