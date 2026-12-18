// Local inputs for folder sync. Nothing here remembers what is on the server.
import { spawn } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMarkdown, parseFrontmatter } from './markdown.js';
import { isNotebook, parseNotebook } from './notebook.js';

function draft(rel, body) {
  let data;
  if (isNotebook(rel)) {
    const { metadata, front } = parseNotebook(body.toString('utf8'));
    data = { ...metadata, ...front };
  } else if (isMarkdown(rel)) {
    data = parseFrontmatter(body.toString('utf8')).data;
  } else return false;
  return data.draft === true || data.publish === false;
}

const read = (file) => readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });

// A cache hit saves a read, hash and draft parse, even across CLI invocations.
// Include inode and change time so replacing a file or restoring mtime invalidates
// its entry. Bump the format when changing the draft rules.
export function localFiles(root, cacheDir) {
  const path = cacheDir && join(cacheDir, hash('sha256', root) + '.json');
  let old = new Map();
  if (path) {
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'));
      if (data.version === 1) old = new Map(data.files);
    } catch { /* missing or corrupt cache: read the files */ }
  }
  const files = new Map();
  let priorFiles;
  let dirty = false;
  return {
    inspect(rel) {
      const file = join(root, rel);
      let stamp, identity;
      if (path) {
        const st = lstatSync(file, { bigint: true });
        if (!st.isFile()) throw new Error('no longer a regular file');
        stamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
        // Birth time distinguishes a reused inode. Hard links and filesystems
        // without that information are left to the content matcher.
        if (st.ino && st.birthtimeNs > 0n && st.nlink === 1n) identity = [st.dev, st.ino, st.birthtimeNs].join('/');
        const entry = old.get(rel);
        if (entry?.stamp === stamp && typeof entry.draft === 'boolean' && /^[a-f0-9]{64}$/.test(entry.sha)) {
          files.set(rel, entry);
          return { sha: entry.sha, draft: entry.draft };
        }
      }
      const body = read(file);
      const entry = { stamp, identity, sha: hash('sha256', body), draft: draft(rel, body) };
      if (path) { files.set(rel, entry); dirty = true; }
      return { ...entry, body };
    },
    priorFile(rel) {
      const id = files.get(rel)?.identity;
      if (!id) return;
      if (!priorFiles) {
        priorFiles = new Map();
        for (const [path, entry] of old) {
          if (!entry?.identity || entry.draft) continue;
          priorFiles.set(entry.identity, priorFiles.has(entry.identity) ? null : { path, sha: entry.sha });
        }
      }
      return priorFiles.get(id);
    },
    // Only a bounded amount of content is held while planning. Never publish
    // different bytes (e.g. a newly edited draft) on a deferred read.
    body({ rel, body, sha }) {
      if (body) return body;
      const bytes = read(join(root, rel));
      if (hash('sha256', bytes) !== sha) throw new Error('file changed during sync, run sync again');
      return bytes;
    },
    save() {
      if (!path || (!dirty && old.size === files.size)) return;
      const temp = path + '.' + randomUUID();
      try {
        mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        writeFileSync(temp, JSON.stringify({ version: 1, files: [...files] }), { mode: 0o600, flag: 'wx' });
        renameSync(temp, path);
      } catch {
        // A read-only home or a full disk must not turn a successful sync into a failure.
        try { rmSync(temp, { force: true }); } catch { /* best effort */ }
      }
    },
  };
}

// One newest-first walk, stopped as soon as every upload has a subject. Limit
// pathspecs on small updates and avoid argv limits on large imports.
export async function commitNotes(root, paths) {
  const notes = new Map(), wanted = new Set(paths);
  if (!wanted.size) return notes;
  const scope = paths.reduce((n, p) => n + Buffer.byteLength(p) + 1, 0) < 64 * 1024 ? paths : ['.'];
  const git = spawn('git', ['-C', root, '--literal-pathspecs', 'log', '--relative', '--no-renames',
    '--format=%x00%s', '--name-only', '-z', '--', ...scope], { stdio: ['ignore', 'pipe', 'ignore'] });
  git.on('error', () => {}); // git is optional
  let pending = '', subject = '', header = false, first = false;
  try {
    for await (const chunk of git.stdout.setEncoding('utf8')) {
      // Each commit starts with NUL, subject, NUL, newline. Names are
      // NUL-terminated, including names containing tabs, newlines or spaces.
      const fields = (pending + chunk).split('\0');
      pending = fields.pop();
      for (const field of fields) {
        if (header) { subject = field.trim(); header = false; first = true; continue; }
        if (!field) { header = true; continue; }
        const rel = first ? field.replace(/^\n/, '') : field;
        first = false;
        if (wanted.delete(rel)) notes.set(rel, subject);
        if (!wanted.size) return notes;
      }
    }
  } catch { /* unavailable history: use the normal import/update notes */ }
  finally { if (git.exitCode == null) git.kill(); }
  return notes;
}
