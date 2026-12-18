// One local file per worker. Closing or replacing it drops both the source and
// all derived state. Only small view models cross to the UI until export.
import { readDataset } from './dataset.js';
import { createProfile } from './profile.js';

let engine;
self.onmessage = async ({ data: { id, action, input } }) => {
  try {
    if (action === 'read') {
      engine = createProfile(await readDataset(input));
      self.postMessage({ id, value: engine.select() });
    } else {
      self.postMessage({ id, value: engine[action](input) });
    }
  } catch (e) { self.postMessage({ id, error: e.message }); }
};
