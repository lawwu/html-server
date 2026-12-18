// Optional workerd tests. Each Worker has its own build, admin secret and
// Durable Object storage. Never start Wrangler in the developer's project.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export async function localWorker(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'html-worker-'));
  const admin = 'ak_' + randomBytes(32).toString('hex');
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode == null && !child.signalCode) {
      await new Promise((done) => { child.once('exit', done); child.kill(); });
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  const root = resolve(import.meta.dirname, '..');
  for (const file of ['src', 'public', 'gallery', 'types', 'cloudflare', 'package.json', 'wrangler.toml']) {
    cpSync(join(root, file), join(cwd, file), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'junction');
  writeFileSync(join(cwd, '.dev.vars'), 'ADMIN_TOKEN=' + admin + '\n', { mode: 0o600 });
  child = spawn(process.env.TEST_WRANGLER,
    ['dev', '--local', '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0'], {
      cwd, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(cwd, 'logs') },
    });
  const base = await new Promise((ready, fail) => {
    let log = '';
    const failed = () => fail(new Error('Local Worker failed to start\n' + log.slice(-2000)));
    const timer = setTimeout(failed, 30000);
    child.once('error', (err) => { clearTimeout(timer); fail(err); });
    child.once('exit', () => { clearTimeout(timer); failed(); });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => {
      log = (log + data).slice(-4000);
      const match = log.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); ready(match[1]); }
    });
  });
  return { base, admin };
}
