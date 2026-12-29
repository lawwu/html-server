// Sign-in for trusted site pages. Callers never choose between a browser session
// and a saved token, or depend on the top bar having cleared old credentials first.
const TOKEN = 'artifact_token', USER = 'artifact_user';

export function createSignIn({ session = '', storage, fetch: send, leave = () => {} }) {
  let memory = '', volatile = false, pending = null;
  const listeners = new Set();
  const read = (key, fallback = '') => { try { return storage.getItem(key) || ''; } catch { return fallback; } };
  const remove = (key) => { try { storage.removeItem(key); } catch { /* storage unavailable */ } };
  const token = () => session ? '' : volatile ? memory : read(TOKEN, memory);
  const notify = () => listeners.forEach((fn) => fn());
  if (session) { remove(TOKEN); remove(USER); }
  // Other tabs share a saved token. Change the visible identity and any live
  // readers with it, even when the next request would already see the new token.
  else storage.watch?.(TOKEN, () => {
    if (volatile) return;
    memory = read(TOKEN);
    pending = null;
    notify();
  });

  const auth = {
    get session() { return session; },
    get token() { return token(); },
    get signedIn() { return !!session || !!token(); },
    save(value) {
      if (session) return true; // a pasted or obsolete token never overrides SSO
      const next = String(value || '').trim(), changed = next !== token();
      memory = next;
      try { storage.setItem(TOKEN, memory); volatile = false; } catch { volatile = true; }
      if (changed) { remove(USER); pending = null; notify(); }
      return !volatile;
    },
    signOut() {
      memory = ''; volatile = true; pending = null;
      remove(TOKEN); remove(USER);
      leave(!!session);
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    request(path, { token: candidate, ...options } = {}) {
      const headers = new Headers(options.headers);
      headers.delete('Authorization');
      const credential = session ? '' : candidate === undefined ? token() : String(candidate).trim();
      if (credential) headers.set('Authorization', `Bearer ${credential}`);
      return send(path, { ...options, headers });
    },
    async identity({ verify = false } = {}) {
      if (session && !verify) return { name: session };
      const current = token();
      if (!session && !current) return null;
      const tail = current.slice(-8);
      // Review needs a live check. The top bar can reuse a display name.
      // Either can join an outstanding request for the same credential.
      if (pending?.token === current) return pending.promise;
      if (!verify) try {
        const saved = JSON.parse(read(USER));
        if (saved?.tail === tail && saved.name) return { name: saved.name };
      } catch { /* no cached name */ }
      const promise = (async () => {
        const r = await auth.request('/api/me');
        if (!r.ok) throw Object.assign(new Error(r.statusText || 'Sign-in failed'), { status: r.status });
        const me = await r.json();
        // A response for an earlier token must not poison the next token's cache.
        if (!session && token() === current) try { storage.setItem(USER, JSON.stringify({ tail, name: me.name })); } catch { /* this visit only */ }
        return me;
      })();
      pending = { token: current, promise };
      try { return await promise; } finally { if (pending?.promise === promise) pending = null; }
    },
  };
  return auth;
}

/** A top-level navigation cannot carry a saved API token. Use a page's authorized
 * share link only when opening a restricted page without an SSO session. */
export function readingPath(page, session) {
  if (page.visibility === 'public' || session) return page.url;
  if (page.kind === 'prompt' || page.kind === 'skill') return '/review/' + page.slug.split('/').map(encodeURIComponent).join('/') + '/runs';
  if (page.kind === 'document') return '/review/' + page.slug.split('/').map(encodeURIComponent).join('/') + '?doc=1';
  if (page.kind === 'sheet') return '/review/' + page.slug.split('/').map(encodeURIComponent).join('/') + '?sheet=1';
  if (page.share_url) return page.share_url;
  // A named reader uses a trusted shell that can attach the saved token.
  return '/review/' + page.slug.split('/').map(encodeURIComponent).join('/');
}

/** The address to send someone. A private or team page's own opens only for its readers,
 * signed in, so those given its share link send that. `n`: stay on this version. */
export function linkToSend(page, n) {
  const path = page.visibility !== 'public' && page.share_url ? page.share_url : page.url;
  const url = new URL(path, location.origin);
  if (n != null) url.searchParams.set('v', String(n));
  return url.href;
}

let browser;
export function browserSignIn() {
  return browser ??= createSignIn({
    session: document.body.dataset.ssoUser || '',
    // Getting localStorage itself may throw; defer access into the guarded methods.
    storage: {
      getItem: (key) => localStorage.getItem(key),
      setItem: (key, value) => localStorage.setItem(key, value),
      removeItem: (key) => localStorage.removeItem(key),
      watch: (key, change) => addEventListener('storage', (e) => {
        if ((e.key === key || e.key === null) && e.storageArea === localStorage) change();
      }),
    },
    fetch: (...args) => fetch(...args),
    leave: (session) => {
      if (!session) return location.reload();
      const form = document.createElement('form');
      form.method = 'post'; form.action = '/api/oidc/logout';
      document.body.append(form); form.submit();
    },
  });
}
