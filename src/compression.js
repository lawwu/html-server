import * as zlib from 'node:zlib';

const options = { chunkSize: 65536, level: 5 };
const MAX_CACHE = 6 * 1024 * 1024;
const gzip = buf => new Promise((resolve, reject) => {
  zlib.gzip(buf, options, (error, data) => error ? reject(error) : resolve(data));
});

// Bound queued input as well as jobs. At saturation compress inline to
// apply backpressure. Cloudflare handles encoding outside this server.
let compressing = 0, queuedBytes = 0;
export function compress(buf, store, graph = false) {
  if (buf.length < 65536) return zlib.gzipSync(buf);
  const eligible = store && zlib.crc32 && buf.length >= 256 * 1024 && buf.length <= MAX_CACHE;
  if (compressing >= 12 || queuedBytes + buf.length > 32 * 1024 * 1024) {
    // Once the queue is full, reuse matching blocks before paying for any
    // inline compression. Don't submit more work to the thread pool.
    return eligible ? navigation(store, buf, graph, true) : zlib.gzipSync(buf, options);
  }
  compressing++;
  queuedBytes += buf.length;
  // With a few simultaneous readers, matching navigation blocks saves
  // substantial work. Past three jobs the comparisons can delay unrelated
  // requests, so hand the complete response to the thread pool.
  const reuse = compressing <= 3 && eligible;
  const task = reuse ? navigation(store, buf, graph) : gzip(buf);
  return task.finally(() => { compressing--; queuedBytes -= buf.length; });
}

// Split near list items and graph records. A new view count or the
// current-page highlight can then change length without shifting all
// remaining blocks. Markup is only a hint, never a source of new content.
function ranges(buf, graph) {
  const start = graph ? 0 : buf.indexOf('<details class="explorer"');
  if (start < 0) return [];
  const end = graph ? buf.length : buf.indexOf('\n</aside>', start);
  if (end < start + 65536) return [];
  const out = [];
  const prefix = buf.subarray(0, start);
  const style = prefix.indexOf('<style>'), styleEnd = prefix.indexOf('</style>');
  if (style >= 0 && styleEnd > style + 65536 && styleEnd < start) out.push([style, styleEnd]);
  let at = start;
  while (at + 160 * 1024 < end) {
    const boundary = buf.indexOf(graph ? '},' : '</li>', at + 128 * 1024);
    if (boundary < 0 || boundary >= end) break;
    out.push([at, boundary]);
    at = boundary;
  }
  out.push([at, end]);
  if (graph) return out;
  const tag = buf.indexOf('<script id="site-graph"', end);
  if (tag >= 0) {
    const nodes = buf.indexOf(',"nodes":[', tag), stop = buf.indexOf('<', tag + 1);
    if (nodes >= 0 && stop > nodes + 65536) out.push([nodes, stop]);
  }
  return out;
}

// One gzip member. A full flush aligns DEFLATE to a byte boundary and
// resets its dictionary so the next block can come from a different page.
const header = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
function deflate(buf, last = false, sync = false) {
  const opts = last ? options : { ...options, finishFlush: zlib.constants.Z_FULL_FLUSH };
  if (buf.length < 4096) return zlib.deflateRawSync(buf, { ...opts, chunkSize: 8192 });
  if (sync) return zlib.deflateRawSync(buf, opts);
  return new Promise((resolve, reject) => {
    zlib.deflateRaw(buf, opts, (err, bytes) => err ? reject(err) : resolve(bytes));
  });
}

async function sharedBlock(cache, raw, sync) {
  // The checksum only indexes the cache. Always compare the full bytes.
  const key = zlib.crc32(raw), hit = cache.map.get(key);
  if (hit?.raw.equals(raw)) {
    cache.map.delete(key);
    cache.map.set(key, hit);
    return hit.bytes;
  }
  const bytes = await deflate(raw, false, sync);
  const size = raw.length + bytes.length;
  if (size > MAX_CACHE || cache.map.has(key)) return bytes;
  while (cache.bytes + size > MAX_CACHE) {
    const oldest = cache.map.keys().next().value;
    cache.bytes -= cache.map.get(oldest).size;
    cache.map.delete(oldest);
  }
  // Copy the slices so neither a full response nor spare zlib buffer space
  // can be kept alive by a short block.
  cache.map.set(key, { raw: Buffer.from(raw), bytes: Buffer.from(bytes), size });
  cache.bytes += size;
  return bytes;
}

async function navigation(store, buf, graph, sync = false) {
  const parts = ranges(buf, graph);
  if (!parts.length) return sync ? zlib.gzipSync(buf, options) : gzip(buf);
  const cache = store.cached('gzip-blocks', () => ({ map: new Map(), bytes: 0 }));
  const blocks = [header];
  let at = 0;
  for (const [from, to] of parts) {
    if (from > at) blocks.push(await deflate(buf.subarray(at, from), false, sync));
    blocks.push(await sharedBlock(cache, buf.subarray(from, to), sync));
    at = to;
  }
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(zlib.crc32(buf));
  trailer.writeUInt32LE(buf.length, 4);
  blocks.push(await deflate(buf.subarray(at), true, sync), trailer);
  return Buffer.concat(blocks);
}
