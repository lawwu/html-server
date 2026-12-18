# Syncing a folder or Quartz repo

`sync` uploads a Quartz repo, an Obsidian vault or any folder of notes, notebooks, HTML
pages and images, one way:

```bash
html-server sync ~/github/my-garden --dry-run        # see what would happen
html-server sync ~/github/my-garden --prune          # upload new and changed files; trash deleted ones
html-server sync ~/github/my-garden --install-hook   # re-sync on every git commit and pull
```

## Folders, files and links

- **A Quartz repo is recognised** by its `quartz.config.yaml` (or `.ts`) next to
  `content/`. Sync then reads `content/` and honours the config's `ignorePatterns`. Any
  other folder is read as is, skipping hidden folders (`.obsidian`, `.git`,
  `.ipynb_checkpoints`). File and directory symlinks are skipped, including links inside
  the selected folder. YAML block and inline exclusion lists are supported; invalid
  exclusions abort before uploads or pruning. TypeScript configs must use a literal list
  of quoted strings for `ignorePatterns` and are never executed.
- **Pages keep their folders:** `plugins/Backlinks.md` becomes `/plugins/Backlinks.md`.
  `/plugins/` automatically lists the folder's pages and subfolders. Existing synced
  pages keep their old addresses until you run `sync DIR --migrate-paths`; the old URLs
  then redirect. A folder's `index.md` remains a regular note in the listing, and
  `[[features]]` links to `features/index.md`, as it did when sync named it `features.md`.
- **Moved pages keep their history.** If another file would use a moved page's
  address, sync names both files and stops before uploading, moving or pruning.
  A dry run checks the same addresses. When filenames differ only in how they
  normalize to an ordinary page name, sync keeps the tracked file and skips
  the duplicate. For a new page, the first file in sorted order wins.
- **Markdown links keep working where the folder is published.** `../finance/profile.md`
  is read from the note's own folder, and `/finance/profile.md` from the top of the synced
  folder: under `--folder research` it is the page `/research/finance/profile.md`.
- **A knowledge bundle is read as one.** A folder whose root `index.md` declares
  `okf_version` (or any folder, with `--okf`) is an [Open Knowledge Format](okf.md) bundle:
  its `index.md` files are their folders' listings and its `log.md` files their history.
- **Assets need unique file names across the folder.** `a/chart.png` and `b/chart.png`
  both publish as `chart.png`. Sync refuses such collisions before uploading, moving or
  pruning anything, including in `--dry-run`; it names both files so you can rename one.
  Names differing only in case or in spaces replaced by dashes also collide.
- **`[[Wikilinks]]` resolve the way Quartz does:** `[[Backlinks]]` finds the note named
  Backlinks wherever it lives (the shortest path wins if several do), `[[plugins/Backlinks]]`
  goes exactly there, `aliases` work, and `[[tags/plugin/emitter]]` goes to that tag.
  Nested tags (`plugin/emitter`) become `plugin-emitter`.

## Sync changes and install hooks

- **Re-runnable:** unchanged files are skipped, changed ones become new versions, and
  drafts stay out. In a git checkout, each new version's note is the commit message that
  last touched the file. Sync compares local hashes with the latest version hashes
  in your server inventory. The CLI caches local file metadata, hashes and draft
  flags in `$HTML_SERVER_HOME/sync-cache` (by default `~/.html-server/sync-cache`).
  Removing this cache forces a fresh read. Dry runs leave it untouched.
- **Renames and directory moves** keep the original page, share link and versions
  when sync can match the file in the same source folder with the same extension.
  A cached file identity can recognize a move with edits. Otherwise sync pairs
  missing and new files only when their content matches uniquely. Copies get new
  pages. Ambiguous matches and unrecognized edits follow the usual new-file and
  optional prune rules. Check `--dry-run --prune` before reorganizing a folder,
  especially after clearing the cache. Upgrade the server with the CLI for bulk
  lookups and move detection.
- **`--prune`** trashes pages that came from this folder but whose file is gone (they can
  be restored), however many the folder has; pages uploaded any other way are never
  touched. A sync failure prevents pruning. An existing empty source folder can be pruned too. A file renamed only in case (`Notes.md` → `notes.md`) renames its page.
- **`--install-hook`** adds `post-commit` and `post-merge` hooks, so every commit and every
  `git pull` re-syncs in the background (with `--prune`); output goes to
  `~/.html-server/sync.log`. Delete the hook files to stop. An existing hook of your own is
  left alone, and you're shown the line to add.

The repo stays where you write; the server keeps a versioned, searchable, linked copy.
Tested against Quartz's own documentation: 111 notes and 15 images, every wikilink
resolving.
