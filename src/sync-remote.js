// HTTP adapter for FolderSync. Missing pages and pagination are protocol details;
// the workflow sees complete source inventories and null for an absent page.
export function syncRemote(api) {
  const enc = encodeURIComponent;
  let bulk = true;
  return {
    async listSourcePages(source, state = 'active') {
      const pages = [], seen = new Set();
      for (let offset = 0; ; offset += 500) {
        const batch = await api('GET', `/api/artifacts?inventory=1&state=${enc(state)}&source=${enc(source)}&limit=500&offset=${offset}`, { auth: 'required' });
        if (!Array.isArray(batch)) throw new Error('invalid source inventory');
        for (const page of batch) {
          if (!page?.slug || (page.state && page.state !== state)) throw new Error('invalid source inventory');
          // A concurrent edit can shift offsets. An overlapping inventory is unsafe to prune.
          if (seen.has(page.slug)) throw new Error('source inventory changed during sync, run sync again');
          seen.add(page.slug);
          pages.push(page);
        }
        if (batch.length < 500) return pages;
      }
    },
    listAssets: () => api('GET', '/api/assets', { auth: 'required' }),
    // An older server ignores inventory=1 and may also lack the lookup route.
    // Only an unsupported route permits falling back to individual descriptions.
    async lookupPages(names) {
      if (!bulk) return null;
      try {
        const pages = await api('POST', '/api/sync/lookup', { body: JSON.stringify({ names }), auth: 'required', json: true });
        if (!Array.isArray(pages) || pages.length !== names.length || pages.some((p, i) => p !== null &&
          (!p?.latest_sha256 || p.slug?.toLowerCase() !== names[i].toLowerCase() || !['active', 'trashed'].includes(p.state)))) {
          throw new Error('invalid sync lookup response');
        }
        return pages;
      } catch (e) {
        if (e.status !== 404 || e.message !== 'no route') throw e;
        bulk = false;
        return null;
      }
    },
    async findPage(name, { required = false } = {}) {
      try { return await api('GET', `/api/artifacts/${enc(name)}`, { auth: required ? 'required' : 'optional' }); }
      catch (e) { if (e.message === 'no such artifact') return null; throw e; }
    },
    putAsset: (name, body) => api('PUT', `/api/assets/${enc(name)}`, { body, auth: 'required' }),
    movePage: (from, to) => api('POST', '/api/moves', { body: JSON.stringify({ moves: [{ from, to }] }), auth: 'required', json: true }),
    // This route also rebinds the source path. A plain move on an older
    // server would leave the next sync looking for the file at its old path.
    async moveSources(source, moves, dryRun) {
      const result = await api('POST', '/api/sync/moves', {
        body: JSON.stringify({ source, moves, dry_run: dryRun }), auth: 'required', json: true,
      });
      if (result?.count !== moves.length || result.dry_run !== dryRun) throw new Error('invalid sync move receipt');
    },
    putPage: (name, body, metadata) => api('PUT', `/api/artifacts/${enc(name)}?${new URLSearchParams({ ...metadata, summary: 1 })}`, { body, auth: 'required' }),
    trashPage: (name) => api('DELETE', `/api/artifacts/${enc(name)}`, { auth: 'required' }),
  };
}
