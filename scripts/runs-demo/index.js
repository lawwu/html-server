// A persistent, loopback-only playground. Never read a real deployment's
// DATABASE_URL, login, database, or tokens. Restarting keeps people's edits.
import { existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../../src/server.js';
import { Store } from '../../src/store.js';
import { seed } from './seed.js';

const home = join(homedir(), '.html-server-runs-demo');
const file = 'artifacts.db';
const host = '127.0.0.1', port = 8766;
const origin = `http://${host}:${port}`;
process.umask(0o077);

// Build off to the side so an interrupted first start never leaves half a demo.
if (!existsSync(home)) {
  const stage = mkdtempSync(home + '-');
  const db = new Store(join(stage, file));
  try {
    const { token, samples } = await seed(db);
    writeFileSync(join(stage, 'demo-token.txt'), token + '\n');
    mkdirSync(join(stage, 'try'));
    for (const sample of samples) writeFileSync(join(stage, 'try', sample.name), sample.content);
  } finally { await db.close(); }
  renameSync(stage, home);
}
if (!existsSync(join(home, file))) throw new Error(`Missing demo database in ${home}`);
const store = new Store(join(home, file));
const server = makeServer(store);
server.once('error', async (error) => {
  await store.close();
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Check ${origin} first.` : error.message);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`Browse skills at ${origin}/?kind=skill and prompts at ${origin}/?kind=prompt`);
  console.log(`Compare results at ${origin}/experiments/SKILL.md?v=2&tab=compare`);
  console.log(`For edits, use the demo account token in ${join(home, 'demo-token.txt')}`);
  console.log(`Sample files to upload are in ${join(home, 'try')}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => store.close()));
