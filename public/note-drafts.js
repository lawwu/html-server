// The server scopes draft_key to the signed-in account and stable page identity.
// A new editing session has its own slot: two tabs must never erase each other's
// pending changes. Only the exact copy acknowledged or discarded is removed.
export function noteDrafts(key, slug) {
  const prefix = 'live-edit:' + key + ':', classic = 'edit:' + key;
  let slot, held;
  function read(storage, name) {
    try {
      const raw = storage.getItem(name), draft = JSON.parse(raw);
      if (typeof draft?.text === 'string') return { ...draft, storage, name, raw };
    } catch { /* unreadable or storage unavailable */ }
  }
  function remove(draft) {
    if (draft === held) held = null;
    try {
      if (draft?.storage && draft.storage.getItem(draft.name) === draft.raw) draft.storage.removeItem(draft.name);
    } catch { /* a stale copy may remain */ }
  }
  function tab() {
    try {
      const current = read(sessionStorage, classic);
      if (current) return current;
      // Migrate a tab draft written before account-specific draft keys.
      const old = read(sessionStorage, 'edit:' + slug);
      if (old) {
        sessionStorage.setItem(classic, old.raw);
        remove(old);
        return read(sessionStorage, classic);
      }
    } catch { /* storage unavailable */ }
  }
  return {
    remove, tab,
    classic(draft) {
      try {
        if (draft) sessionStorage.setItem(classic, JSON.stringify(draft));
        else sessionStorage.removeItem(classic);
        return true;
      } catch { return false; }
    },
    keep(draft) {
      try {
        slot ??= prefix + crypto.getRandomValues(new Uint32Array(4)).join('-');
        const raw = JSON.stringify({ ...draft, at: Date.now() });
        localStorage.setItem(slot, raw);
        return { ...draft, storage: localStorage, name: slot, raw };
      } catch { return draft; }
    },
    hold(draft) {
      // Keep even a failed storage write available in memory for comparison.
      held = draft;
      slot = null;
    },
    recovery(includeTab) {
      if (held) return held;
      const copies = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const name = localStorage.key(i);
          if (!name?.startsWith(prefix) || name === slot) continue;
          const draft = read(localStorage, name);
          if (draft) copies.push(draft);
        }
      } catch { /* offline recovery unavailable */ }
      return copies.sort((a, b) => b.at - a.at)[0] ?? (includeTab ? tab() : null);
    },
    get atRisk() { return !!held && !held.storage; },
  };
}
