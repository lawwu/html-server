// Child process launched by --separate-client. Only a temporary fixture token
// crosses the private IPC channel. Neither arguments nor output contain it.
import { once } from 'node:events';
import { mixedLoad } from './http.js';

if (!process.send) throw new Error('use bench/run.js --concurrency=8 --separate-client');
const [args] = await once(process, 'message');
const result = await mixedLoad(...args, async () => {
  process.send('warm');
  await once(process, 'message');
});
process.send(result);
process.disconnect();
