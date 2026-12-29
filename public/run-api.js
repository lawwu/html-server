import { encodePath, openingAddress } from './page-address.js';
import { browserSignIn } from './signin.js';

export const auth = browserSignIn();
export const pathOf = encodePath;
export const artifact = (slug) => `/api/artifacts/${pathOf(slug)}`;
/** Where a page opens for this reader, at `version`. `query`: more parameters. */
export const pageAddress = (page, version, query) => openingAddress(page, { session: auth.session, version, query });

export async function request(path, options) {
  if (!path.startsWith('/api/') || new URL(path, location.href).origin !== location.origin) throw new Error('Invalid API address');
  const response = await auth.request(path, { cache: 'no-store', redirect: 'error', ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || response.statusText), { status: response.status });
  }
  return response;
}

export const json = async (path, options) => (await request(path, options)).json();
export const readText = async (path) => (await request(path)).text();
export const formatSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
export const when = (time) => new Date(time * 1000).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
