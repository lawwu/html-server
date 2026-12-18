// One-way folder reconciliation. Owns discovery, identity, dry-run decisions and
// failure-aware pruning; remote is the page/asset interface in sync-remote.js.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { noteSlug, pageNameKey, syncedSlug, ASSET_RE } from './markdown.js';
import { bundleInfo, frontmatter } from './okf.js';
import { commitNotes, localFiles } from './sync-files.js';
import { pageUrl, validatePath } from './paths.js';

export class SyncError extends Error {}
const fail = (message) => { throw new SyncError(message); };
const bySourcePath = (pages) => new Map(pages.filter((p) => p.source_path).map((p) => [p.source_path, p]));
const address = (rel, folder) => [folder?.replace(/^\/+|\/+$/g, ''), ...rel.split('/').map(noteSlug)].filter(Boolean).join('/');

function checkTrash(page) {
  if (page?.state === 'trashed') fail(`page is in the trash. Run html-server trash restore ${page.slug} before syncing`);
}

// Keep network work bounded independently of repository size. Planning and
// reporting stay in discovery order even if requests complete out of order.
const CONCURRENCY = 12;
async function each(items, task) {
  let next = 0;
  async function worker() {
    while (next < items.length) await task(items[next++]);
  }
  await Promise.all(Array.from({ length: Math.min(items.length, CONCURRENCY) }, worker));
}

// Most files already have an authoritative owner inventory entry. Probe just
// the missing addresses, including flat names from other checkouts. A failed
// lookup must never be interpreted as permission to create a new page.
async function lookup(remote, names) {
  const results = new Map(), single = [], batches = [];
  const list = [...names];
  for (let i = 0; i < list.length; i += 500) batches.push(list.slice(i, i + 500));
  await each(batches, async (batch) => {
    try {
      const pages = await remote.lookupPages?.(batch);
      if (pages == null) { single.push(...batch); return; }
      if (pages.length !== batch.length) fail('incomplete sync lookup');
      batch.forEach((name, i) => results.set(name, pages[i]));
    } catch (error) {
      for (const name of batch) results.set(name, { error });
    }
  });
  await each(single, async (name) => {
    try { results.set(name, await remote.findPage(name, { required: true })); }
    catch (error) { results.set(name, { error }); }
  });
  return (name) => {
    const page = results.get(name);
    if (page?.error) throw page.error;
    // Discard a different page found through an alias or an old address.
    return page?.slug.toLowerCase() === name.toLowerCase() ? page : null;
  };
}

async function inventory(remote, root, items, synced, opts) {
  const byName = new Map(synced.map((p) => [p.slug.toLowerCase(), p]));
  const names = new Set();
  const request = (name) => {
    // An overlong flat name cannot exist. Don't invalidate an entire batch
    // because of one local path that the server wouldn't accept.
    if (name.length <= 500 && !byName.get(name.toLowerCase())?.latest_sha256) names.add(name);
  };
  let trash, trashError;
  for (const item of items) {
    if (item.asset || item.error || item.draft) continue;
    const { rel, previous } = item;
    if (previous) {
      if (!previous.latest_sha256) names.add(previous.slug);
      // Only a migration or a possible legacy flat address needs a new slug.
      if (!opts.migratePaths && (previous.slug.includes('/') || (!opts.folder && !rel.includes('/')))) continue;
    }
    const desired = address(rel, opts.folder);
    item.desired = desired;
    if (previous) {
      if (opts.migratePaths && previous.slug !== desired) request(desired);
      continue;
    }
    // A reappearing file may be in the trash at a different published address.
    if (!trash && !trashError) {
      try {
        const pages = await remote.listSourcePages(root, 'trashed');
        trash = bySourcePath(pages);
        for (const p of pages) if (!byName.has(p.slug.toLowerCase())) byName.set(p.slug.toLowerCase(), p);
      } catch (error) { trashError = error; }
    }
    if (trashError) { item.error = trashError; continue; }
    try { checkTrash(trash.get(rel)); } catch (error) { item.error = error; continue; }
    const flat = syncedSlug(rel);
    if (flat.toLowerCase() !== desired.toLowerCase()) {
      item.legacy = flat;
      request(flat);
    }
    request(desired);
  }
  const fetched = await lookup(remote, names);
  return (name) => {
    const known = byName.get(name.toLowerCase());
    return known?.latest_sha256 ? known : fetched(name);
  };
}

// Match only files that disappeared and appeared in this source. Cached file
// identity can disambiguate equal content and edits made during a move. Without
// it, require a one-to-one match on the latest bytes and the file extension.
function matchRenames(items, synced, files) {
  if (!synced.length) return;
  const present = new Set(items.map((i) => i.rel));
  const missing = synced.filter((p) => p.source_path && p.latest_sha256 && !present.has(p.source_path));
  if (!missing.length) return;
  const unique = (rows, key) => {
    const map = new Map();
    for (const row of rows) {
      const k = key(row);
      map.set(k, map.has(k) ? null : row);
    }
    return map;
  };
  const byPath = unique(missing, (p) => p.source_path);
  const claimed = new Set(), fresh = [];
  const ext = (rel) => extname(rel).toLowerCase();
  for (const item of items) {
    if (item.asset || item.draft || item.error) continue;
    if (!item.previous) fresh.push(item);
    const prior = files.priorFile(item.rel);
    const page = prior && byPath.get(prior.path);
    if (!page || ext(prior.path) !== ext(item.rel)) continue;
    claimed.add(page);
    if (item.previous) {
      // A local rename onto another tracked path must not overwrite that
      // page's history and then let --prune remove the original.
      item.error = new SyncError(`cannot move ${page.slug}, destination already belongs to ${item.previous.slug}`);
    } else if (prior.sha !== page.latest_sha256 && item.sha !== page.latest_sha256) {
      item.error = new SyncError(`page changed since the file moved: ${page.slug}`);
    } else item.rename = page;
  }
  if (!fresh.length) return;
  const key = (path, sha) => ext(path) + ':' + sha;
  const old = unique(missing, (p) => key(p.source_path, p.latest_sha256));
  for (const [k, item] of unique(fresh, (i) => key(i.rel, i.sha))) {
    const page = old.get(k);
    if (item && !item.rename && page && byPath.get(page.source_path) && !claimed.has(page)) item.rename = page;
  }
}

function pageTarget(item, at, opts) {
  const { rel, desired, legacy } = item;
  let { previous } = item;
  if (!previous && legacy) {
    const p = at(legacy);
    if (p?.slug === legacy && p.source_path === rel && p.can_edit && p.state === 'active') previous = p;
  }
  // Case-only changes retain the existing rename_from upload semantics.
  const candidate = item.rename;
  if (previous && candidate && previous.slug !== candidate.slug) fail('both a previous source and a legacy page match this file');
  const sourceMove = !previous && candidate && (candidate.slug === desired || candidate.slug.toLowerCase() !== desired.toLowerCase())
    ? candidate : null;
  previous ??= sourceMove;
  // A published address chosen independently on the server stays put unless
  // the user explicitly asks to reset it with --migrate-paths.
  const followsPath = sourceMove && sourceMove.slug === address(sourceMove.source_path, opts.folder);
  const name = previous && !opts.migratePaths && !followsPath ? previous.slug : desired;
  if (name !== previous?.slug) validatePath(name);
  return { name, previous, sourceMove };
}

// Resolve the entire folder before choosing among duplicate filenames. A
// moved page also owns its current address when migration will redirect it.
function reservePages(items, at, opts) {
  const owners = new Map();
  for (const item of items) {
    if (item.asset) continue;
    if (!item.error && !item.draft) {
      try { item.target = pageTarget(item, at, opts); }
      catch (error) { item.error = error; }
    }
    // A draft or a failed inspection still has a history another file must
    // not take. Only successful plans below count as present for pruning.
    const page = item.target?.previous ?? item.previous ?? item.rename;
    if (page) owners.set(page.slug.toLowerCase(), item);
  }
  for (const item of items) {
    if (!item.target) continue;
    const { name } = item.target;
    const owner = owners.get(name.toLowerCase());
    if (!owner || owner === item) continue;
    // Ordinary names that normalize alike still skip the duplicate. Prefer
    // the tracked file even if a newly added spelling sorts before it.
    if (owner.previous && owner.target?.name === owner.previous.slug && owner.previous.slug === address(owner.rel, opts.folder)) {
      item.duplicate = owner.rel;
    } else fail(`page name collision: ${owner.rel} and ${item.rel} both use ${name}; rename one before syncing`);
  }
}

function planPage(item, at, seen, flat, okf) {
  const { rel, desired, target: { name, previous, sourceMove } } = item;
  const key = name.toLowerCase();
  const duplicate = item.duplicate ?? seen.get(key);
  if (duplicate) {
    // A duplicate migration still has a local file. Leave its page in place.
    if (previous && !seen.has(previous.slug.toLowerCase())) seen.set(previous.slug.toLowerCase(), rel);
    return { duplicate, name };
  }
  seen.set(key, rel);
  if (previous && !name.includes('/') && desired?.includes('/')) flat.push([name, desired]);

  const from = previous && previous.slug !== name ? previous.slug : null;
  if (from) {
    const target = at(name);
    checkTrash(target);
    if (target && target.slug !== from) fail('destination is already in use');
    // A move keeps its old address reserved. Protect the original inventory
    // entry from prune in both real and simulated runs.
    seen.set(from.toLowerCase(), rel);
  }
  const page = previous?.latest_sha256 ? previous : at(previous?.slug ?? name);
  checkTrash(page);
  const renamed = page && !from && page.slug !== name ? page.slug : null;
  const latest = page?.latest_sha256 ?? page?.versions?.at(-1)?.sha256;
  // Bundle membership changes the listing even if the bytes are identical.
  const membershipChanged = page?.okf !== undefined && !!page.okf !== okf;
  const action = renamed ? 'renamed' : latest === item.sha && !membershipChanged ? 'unchanged' : latest ? 'updated' : 'new';
  return { name, action, from, renamed, sourceMove, wasOkf: !!page?.okf };
}

async function moveSources(remote, root, items, dryRun) {
  const batches = [];
  for (let i = 0; i < items.length; i += 500) batches.push(items.slice(i, i + 500));
  await each(batches, async function move(batch) {
    try {
      const moves = batch.map(({ sourceMove: page, name, rel }) => ({
        from: page.slug, to: name, previous_path: page.source_path, path: rel, sha256: page.latest_sha256,
      }));
      await remote.moveSources(root, moves, dryRun);
      for (const item of batch) item.rebound = true;
    } catch (error) {
      // A conflict rolls back the entire transaction. Isolate it without
      // replaying any request whose outcome is unknown (e.g. a lost response).
      if (error.status === 409 && batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        await move(batch.slice(0, mid));
        await move(batch.slice(mid));
      } else for (const item of batch) item.error = error;
    }
  });
}

export class FolderSync {
  #quartz;
  #remote;
  #emit;
  #cacheDir;

  constructor(dir, { remote, onEvent = () => {}, cacheDir } = {}) {
    if (!dir || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail('usage: sync DIR [--private | [--team NAME] [--team-only]] [--folder FOLDER] [--migrate-paths] [--prune] [--dry-run] [--install-hook] [--okf]');
    this.root = resolve(dir);
    this.#quartz = quartzConfig(this.root);
    if (this.#quartz) {
      this.root = join(this.root, 'content');
      onEvent({ type: 'quartz', ignore: this.#quartz.ignore });
    }
    this.#remote = remote;
    this.#emit = onEvent;
    this.#cacheDir = cacheDir;
  }

  async run(opts = {}) {
    const { root } = this, remote = this.#remote, emit = this.#emit;
    const ignore = (this.#quartz?.ignore ?? []).map(ignorePattern);
    const items = [], assets = new Map();
    (function walk(dir, prefix) {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        const f = entry.name;
        if (f.startsWith('.') || f === 'node_modules') continue;
        const rel = prefix + f;
        if (ignore.some((matches) => matches(rel))) continue;
        if (entry.isSymbolicLink()) { emit({ type: 'symlink', path: rel }); continue; }
        if (entry.isDirectory()) { walk(join(dir, f), rel + '/'); continue; }
        if (!entry.isFile()) continue;
        if (ASSET_RE.test(f)) {
          // Assets share a namespace. Preflight every name before contacting the server.
          const asset = f.trim().replace(/\s+/g, '-'), key = asset.toLowerCase();
          if (assets.has(key)) fail(`asset name collision: ${assets.get(key)} and ${rel} use the same asset name (${asset}); rename one before syncing`);
          assets.set(key, rel);
          items.push({ rel, asset });
        } else if (/\.(md|markdown|html?|ipynb)$/i.test(f)) items.push({ rel });
      }
    })(root, '');
    if (!items.length && !opts.prune) fail(`no notes, pages or images under ${root}`);

    // A knowledge bundle (Open Knowledge Format) says so in its root index.md; --okf says so for one that doesn't.
    const bundle = okfBundle(root);
    const okf = !!(opts.okf || bundle);
    if (okf) emit({ type: 'okf', version: bundle?.okfVersion ?? '' });

    const [synced, images] = await Promise.all([remote.listSourcePages(root), assets.size ? remote.listAssets() : []]);
    const bySource = bySourcePath(synced);
    const known = new Map(images.map((a) => [a.name.toLowerCase(), a.sha256]));
    const files = localFiles(root, this.#cacheDir);
    let budget = opts.dryRun ? 0 : 32 * 1024 * 1024;
    for (const item of items) {
      if (!item.asset) item.previous = bySource.get(item.rel);
      try {
        const { sha, draft, body } = files.inspect(item.rel);
        item.sha = sha;
        item.draft = draft;
        const latest = item.asset ? known.get(item.asset.toLowerCase()) : item.previous?.latest_sha256;
        if (!draft && body && sha !== latest && body.length <= budget) {
          item.body = body;
          budget -= body.length;
        }
      } catch (error) { item.error = error; }
    }
    const at = await inventory(remote, root, items, synced, opts);
    if (remote.moveSources) matchRenames(items, synced, files);
    reservePages(items, at, opts);
    const seen = new Map(), flat = [], uploads = [], moves = [], renames = [];
    for (const item of items) {
      if (item.error || item.draft) continue;
      try {
        if (item.asset) {
          const key = item.asset.toLowerCase();
          item.name = item.asset;
          item.action = known.get(key) === item.sha ? 'unchanged' : known.has(key) ? 'updated' : 'new';
        } else Object.assign(item, planPage(item, at, seen, flat, okf));
        if (item.sourceMove) renames.push(item);
        else if (item.from) moves.push(item);
        if (item.action && item.action !== 'unchanged') uploads.push(item);
        else item.body = null;
      } catch (error) { item.error = error; }
    }

    await moveSources(remote, root, renames, !!opts.dryRun);
    if (!opts.dryRun) {
      // Moves must land before their uploads. Keep a successful move even if
      // the subsequent PUT fails, and never upload after a rejected move.
      await each(moves, async (item) => {
        try { await remote.movePage(item.from, item.name); item.moved = true; }
        catch (error) { item.error = error; }
      });
      const ready = uploads.filter((item) => !item.error);
      const notes = await commitNotes(root, ready.filter((item) => !item.asset).map((item) => item.rel));
      await each(ready, async (item) => {
        const { rel, name, renamed, action } = item;
        try {
          const body = files.body(item);
          if (item.asset) return await remote.putAsset(name, body);
          const note = notes.get(rel) || (renamed ? `renamed from ${renamed}` : action === 'new' ? 'imported' : 'synced');
          const metadata = { note, source: root, name: pageNameKey(rel.split('/').map(noteSlug).join('/')), path: rel };
          // After a local move newly authored links use the new folder. A
          // server-only move still keeps the previous version's link base.
          if (name === address(rel, opts.folder)) metadata.sync_base = 'current';
          if (renamed) metadata.rename_from = renamed;
          if (okf || item.wasOkf) metadata.okf = okf ? '1' : '0';
          if (action === 'new') {
            const visibility = opts.visibility ?? (opts.private ? 'private' : null);
            if (visibility) metadata.visibility = visibility;
            if (opts.team) metadata.team = opts.team;
          }
          item.url = (await remote.putPage(name, body, metadata)).url;
        } catch (error) { item.error = error; }
        finally { item.body = null; }
      });
    }

    const count = { new: 0, updated: 0, renamed: 0, moved: 0, unchanged: 0, skipped: 0, failed: 0, trashed: 0 };
    const changed = (action, path, details = {}) => emit({ type: 'change', action, path, dryRun: !!opts.dryRun, ...details });
    for (const { rel, action, name, asset, draft, duplicate, from, moved, error, url, renamed, sourceMove, rebound } of items) {
      if (rebound) {
        count.renamed++;
        changed('renamed', sourceMove.source_path, { target: name });
        if (action === 'unchanged') continue;
      } else if (!sourceMove && (moved || (opts.dryRun && from))) { count.moved++; changed('moved', from, { target: name }); }
      if (error) { count.failed++; emit({ type: 'failure', path: rel, error }); }
      else if (draft) { count.skipped++; changed('draft', rel); }
      else if (duplicate) { count.skipped++; emit({ type: 'duplicate', path: rel, previous: duplicate, name }); }
      else {
        count[action]++;
        if (action === 'unchanged') continue;
        if (opts.dryRun) changed(action, rel, { target: asset ? `/assets/${name}` : pageUrl(name) });
        else changed(action, rel, asset ? {} : { url, renamedFrom: renamed });
      }
    }

    if (!opts.dryRun && !count.failed) files.save();
    if (opts.prune && count.failed === 0) {
      const missing = synced.filter((p) => !seen.has(p.slug.toLowerCase())).map(({ slug }) => ({ slug }));
      if (!opts.dryRun) await each(missing, async (item) => {
        try { await remote.trashPage(item.slug); } catch (error) { item.error = error; }
      });
      for (const { slug, error } of missing) {
        if (error) { count.failed++; emit({ type: 'failure', path: slug, trashing: true, error }); }
        else { count.trashed++; changed('trashed', slug); }
      }
    }
    return { counts: count, flat, dryRun: !!opts.dryRun };
  }
}

/** What the folder's index.md says of its bundle ({ okfVersion, license }) when it declares `okf_version`, else null. */
function okfBundle(root) {
  for (const name of ['index.md', 'index.markdown']) {
    const file = join(root, name);
    if (!existsSync(file) || !lstatSync(file).isFile()) continue;
    const info = bundleInfo(frontmatter(readFileSync(file, 'utf8')));
    if (info.okfVersion) return info;
  }
  return null;
}

/** A Quartz repo's settings, if DIR is one: { ignore: [patterns] } from quartz.config.yaml (or .ts), or null. */
function quartzConfig(dir) {
  if (!statSync(join(dir, 'content'), { throwIfNoEntry: false })?.isDirectory()) return null;
  const cfg = ['quartz.config.yaml', 'quartz.config.yml', 'quartz.config.default.yaml', 'quartz.config.ts']
    .map((f) => join(dir, f)).find((f) => existsSync(f));
  if (!cfg) return null;
  const text = readFileSync(cfg, 'utf8');
  let ignore = [];
  try {
    if (cfg.endsWith('.ts')) {
      // Never execute a vault's config. Accept only a literal list of quoted strings;
      // expressions/spreads/unknown syntax must not silently discard privacy rules.
      const code = text.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m, quoted) => quoted ?? ' ');
      const literal = /(?:^|[,{])\s*(?:ignorePatterns|"ignorePatterns"|'ignorePatterns')\s*:\s*(\[(?:\s*(?:"[^"\\]*"|'[^'\\]*')\s*,?)*\s*\])\s*(?=[,}])/s.exec(code)?.[1];
      if (!literal || [...code.matchAll(/\bignorePatterns\b/g)].length !== 1) throw new Error('ignorePatterns must be a single explicit literal list of quoted strings');
      ignore = parseYaml(literal);
    } else {
      const config = parseYaml(text, { maxAliasCount: 100 });
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('expected a YAML configuration object');
      const settings = config.configuration ?? config;
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('expected a configuration object');
      ignore = Object.hasOwn(settings, 'ignorePatterns') ? settings.ignorePatterns : [];
    }
    if (!Array.isArray(ignore) || ignore.some((p) => typeof p !== 'string' || !p.trim())) throw new Error('ignorePatterns must be a list of nonempty strings');
  } catch (e) { fail(`cannot read exclusions from ${cfg}: ${e.message}`); }
  return { ignore };
}

/** Quartz-style ignore patterns: a bare name matches that folder or file anywhere; *, ** and ? glob. */
function ignorePattern(pat) {
  if (!/[*?]/.test(pat)) return (rel) => rel.split('/').includes(pat.replace(/\/$/, ''));
  const re = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
  const pattern = new RegExp(`(^|/)${re}(/|$)`);
  return (rel) => pattern.test(rel);
}
