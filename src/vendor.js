// Browser libraries served from the installed packages, without a build step, under
// /_static/vendor/<package>/<file>:
//
// - Yjs, for the live note editor (public/edit.js): yjs's ES module and every module it
//   reaches (lib0's), with their bare imports ('lib0/array') rewritten to those addresses.
//   The browser and the server then run the same Yjs, the one package.json pins.
// - Excalidraw, for the whiteboard page type (types/whiteboard.html): its production UMD
//   build, the fonts and chunks it loads from beside it (EXCALIDRAW_ASSET_PATH), and the
//   React 18 UMD builds it runs on. Sandboxed pages load these from an opaque origin, so
//   they're sent with Access-Control-Allow-Origin: * (fonts are fetched with CORS).
//
// Under Node the files are read from node_modules; on Cloudflare, where there is no
// node_modules at run time, cloudflare/bundle-files.js packs them in as vendor/<path>.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileBytes } from './files.js';
import { ApiError } from './text.js';

/** Where the browser loads Yjs from. */
export const YJS_URL = '/_static/vendor/yjs/dist/yjs.mjs';
const PREFIX = '/_static/vendor/';
/** What a browser build takes, in the order a bundler would (Node's own algorithm, with these conditions). */
const CONDITIONS = new Set(['browser', 'module', 'import', 'default']);
const PACKAGES = new Set(['yjs', 'lib0', 'isomorphic.js']);
const IMPORT_RE = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\2/g;

/** Whole files served as they are: package → the paths in it (a path ending in / is a folder, everything in it). */
const FILES = {
  react: ['umd/react.production.min.js'],
  'react-dom': ['umd/react-dom.production.min.js'],
  '@excalidraw/excalidraw': ['dist/excalidraw.production.min.js', 'dist/excalidraw-assets/'],
};
/**
 * Left out where the files are packed (the Cloudflare bundle, the static docs site), to keep
 * them small: the translations (the board is in English). Not the vendor-*.js chunk:
 * Excalidraw loads it on every start, and throws without it.
 */
export const NOT_PACKED = /^@excalidraw\/excalidraw\/dist\/excalidraw-assets\/locales\//;
const TYPES = { js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', woff2: 'font/woff2', json: 'application/json', txt: 'text/plain; charset=utf-8' };
/** Where the board loads Excalidraw from. */
export const EXCALIDRAW = {
  react: `${PREFIX}react/umd/react.production.min.js`,
  reactDom: `${PREFIX}react-dom/umd/react-dom.production.min.js`,
  script: `${PREFIX}@excalidraw/excalidraw/dist/excalidraw.production.min.js`,
  assets: `${PREFIX}@excalidraw/excalidraw/dist/`,
};

/** The folder of package `name`, as Node finds it from `from`: the nearest node_modules up. */
function packageDir(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) throw new Error(`can't find the ${name} package from ${from}`);
  }
}

function pick(target) {
  if (typeof target === 'string') return target;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
  for (const [cond, next] of Object.entries(target)) if (CONDITIONS.has(cond)) { const found = pick(next); if (found) return found; }
  return null;
}

/** A bare specifier ('lib0/array') as { pkg, dir, file }: the file a browser build loads. */
function resolveBare(spec, from) {
  const [pkg, ...rest] = spec.split('/');
  if (!PACKAGES.has(pkg)) throw new Error(`the browser's Yjs imports ${spec}, which isn't served: add its package to src/vendor.js`);
  const dir = packageDir(pkg, from);
  const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const sub = rest.length ? `./${rest.join('/')}` : '.';
  const exp = json.exports;
  const target = exp == null ? (sub === '.' ? json.module || json.main : sub)
    : typeof exp === 'string' || (typeof exp === 'object' && !Object.keys(exp).some((k) => k.startsWith('.'))) ? (sub === '.' ? pick(exp) : null)
      : pick(exp[sub]);
  if (!target) throw new Error(`${pkg} has no browser module for ${spec}`);
  return { pkg, dir, file: join(dir, target) };
}

/** The whole files (FILES), as path under /_static/vendor/ → absolute file. */
function wholeFiles(root) {
  const out = new Map();
  for (const [pkg, paths] of Object.entries(FILES)) {
    const dir = packageDir(pkg, root);
    const walk = (rel) => {
      const abs = join(dir, rel);
      if (statSync(abs).isDirectory()) for (const f of readdirSync(abs)) walk(`${rel.replace(/\/$/, '')}/${f}`);
      else out.set(`${pkg}/${rel}`, abs);
    };
    for (const p of paths) walk(p);
  }
  return out;
}

/** path under /_static/vendor/ → its bytes, for everything served there. */
let cached = null;
export function vendorFiles() {
  if (cached) return cached;
  const out = new Map();
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const [path, abs] of wholeFiles(root)) out.set(path, readFileSync(abs));
  const urlOf = (pkg, dir, file) => `${pkg}/${relative(dir, file).split(sep).join('/')}`;
  const start = resolveBare('yjs', root);
  const queue = [start];
  const seen = new Set();
  while (queue.length) {
    const { pkg, dir, file } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    // The pattern also meets imports in comments (JSDoc's import('./x.js') types): only
    // files that exist are followed, and a specifier that resolves to none is left as it is.
    const source = readFileSync(file, 'utf8').replace(IMPORT_RE, (whole, lead, q, spec) => {
      if (spec.startsWith('.')) { const next = join(dirname(file), spec); if (existsSync(next)) queue.push({ pkg, dir, file: next }); return whole; }
      let found;
      try { found = resolveBare(spec, dirname(file)); } catch { return whole; }
      if (!existsSync(found.file)) return whole;
      queue.push(found);
      return `${lead}${q}${PREFIX}${urlOf(found.pkg, found.dir, found.file)}${q}`;
    });
    out.set(urlOf(pkg, dir, file), Buffer.from(source));
  }
  return (cached = out);
}

/** One of those files, by its path under /_static/vendor/: { body, type }, or a 404. */
export function vendorFile(path) {
  const type = TYPES[path.split('.').pop()];
  if (!type || path.split('/').includes('..')) throw new ApiError(404, 'not found');
  if (globalThis.__HTML_SERVER_FILES__) {
    try { return { body: fileBytes(`vendor/${path}`), type }; } catch { throw new ApiError(404, 'not found'); }
  }
  const body = vendorFiles().get(path);
  if (body == null) throw new ApiError(404, 'not found');
  return { body, type };
}
