// PROTOTYPE · Disposable loopback fixture. The walkthrough and its button
// exist only in this script. HTML Server itself has no agent runner or clock.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Store } from '../../src/store.js';
import { handleRequest } from '../../src/server.js';
import { name, spec, update } from './report.js';

const store = new Store(':memory:');
const owner = store.createUser('mira');
const user = store.userForToken(owner).id;
const key = store.maintenanceToken(user).token;
const first = update(null, 4);
store.putVersion(user, name, Buffer.from(first.source), { note: first.summary });
const plan = store.maintenance.configure(user, name, spec);
const p = store.maintenance.propose(user, name, { ...plan, ...update(first.source, 5) });
store.maintenance.decide(user, name, { proposal_id: p.proposal_id, decision: 'approve' });

// Only seed data is backdated. No API accepts a verification timestamp.
const id = store.find(name).id, lastWeek = Date.now() / 1000 - 9 * 86400;
store.run('UPDATE version_verifications SET verified_at = ? WHERE artifact_id = ?', lastWeek, id);
store.run('UPDATE versions SET created_at = ? - (2 - n) * 604800 WHERE artifact_id = ?', lastWeek, id);
store.run('UPDATE artifacts SET created_at = ?, updated_at = ? WHERE id = ?', lastWeek - 604800, lastWeek, id);

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const walkthrough = readFileSync(here('walkthrough.html'), 'utf8')
  .replace('DEMO_OWNER', JSON.stringify(owner)).replace('DEMO_NAME', JSON.stringify(name));
const headers = { 'Cache-Control': 'no-store', 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' };
let running = false;
const server = createServer(async (req, res) => {
  if (req.headers.host !== address) return res.writeHead(403).end();
  if (req.url === '/_demo' && req.method === 'GET') {
    return res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(walkthrough);
  }
  if (req.url === '/_demo/prepare' && req.method === 'POST') {
    if (req.headers.origin !== origin || req.headers['x-demo'] !== 'prepare') return res.writeHead(403).end();
    if (running) return res.writeHead(409).end();
    running = true;
    try {
      // Fixed fixture only. No browser input reaches the executable or its environment.
      const { stdout } = await promisify(execFile)(process.execPath, [here('agent.js')], {
        timeout: 15000, env: { HTML_SERVER_URL: origin, HTML_SERVER_TOKEN: key, HTML_SERVER_HOME: here('.') },
      });
      const proposal = JSON.parse(stdout);
      console.log('Awaiting owner review at ' + proposal.review_url);
      res.writeHead(201, { ...headers, 'Content-Type': 'application/json' }).end(stdout);
    } catch (e) {
      console.error(e.stderr || e.message);
      res.writeHead(409, headers).end('Could not prepare the report. Check the console and reload the demo.');
    } finally { running = false; }
    return;
  }
  await handleRequest(store, req, res, { accessLog(line) {
    if (line.includes('/api/maintenance/')) console.log(line);
  } });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = '127.0.0.1:' + server.address().port, origin = 'http://' + address;
console.log(`\nLiving artifacts  ·  local demo\n\n  Open  ${origin}/_demo\n\n  The page signs you in to an in-memory demo as Mira.\n  Press Ctrl+C to discard it. Restart for another walkthrough.\n`);
