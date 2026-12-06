// Boots the built app on a throwaway database and checks it answers. Used by CI after `npm run build`.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const db = join(tmpdir(), `homebase-boot-${process.pid}.db`);
const port = await new Promise((ok) => {
  const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); });
});
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/src/index.ts'], {
  env: { ...process.env, HOMEBASE_DB: db, PORT: String(port) },
});
let out = '';
for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (out = (out + d).slice(-600)));
let exited = false;
server.on('exit', () => (exited = true));

let error = '';
try {
  const url = `http://127.0.0.1:${port}`;
  let boot;
  for (const end = Date.now() + 20000; !boot && !exited && Date.now() < end; ) {
    boot = await fetch(`${url}/api/bootstrap`).catch(() => null);
    if (!boot) await new Promise((r) => setTimeout(r, 300));
  }
  if (!boot) error = exited ? 'server exited early' : 'no answer from /api/bootstrap within 20 s';
  else if (boot.status !== 200 || (await boot.json()).needsSetup !== true) error = `/api/bootstrap gave ${boot.status} or needsSetup was not true`;
  else {
    const home = await fetch(`${url}/`);
    const html = await home.text();
    if (!home.ok || !home.headers.get('content-type')?.includes('text/html') || !html.includes('<html')) error = `GET / is not the built page (${home.status}); did npm run build run?`;
  }
} finally {
  server.kill();
  await new Promise((r) => (exited ? r() : server.on('exit', r)));
  for (const f of ['', '-wal', '-shm']) rmSync(db + f, { force: true });
}
if (error) { console.error(`boot-check failed: ${error}\nserver output: ${out.trim()}`); process.exit(1); }
console.log('boot-check ok');
