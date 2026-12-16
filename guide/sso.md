# Single sign-on

With single sign-on (SSO) through your company's identity provider, nobody gets in without
signing in: every page, the gallery, search, share links and the API need a sign-in in the
browser or an API token. People sign in once in the browser, and make their own API token
(for the CLI, MCP and scripts) on their **Account** page. It works with any OpenID Connect
(OIDC) provider: Microsoft Entra ID, Okta, Google Workspace, Auth0, Keycloak. It's off unless
you set it up, and modelled on [agile-tools](https://github.com/rubiss-projects/agile-tools)' SSO.

## Set up the provider

Register html-server with the provider as a web app using the authorization code
flow (not SAML), with the redirect URI `https://YOUR-SERVER/api/oidc/callback`, then give the
server:

| Setting | |
| --- | --- |
| `OIDC_ISSUER` | The provider's issuer URL (Entra: `https://login.microsoftonline.com/<tenant-id>/v2.0`) |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The app's ID and secret |
| `OIDC_ADMIN_EMAILS` | Optional: who becomes an admin on first sign-in, e.g. `you@company.com`. Never by an email the provider says is unverified (`email_verified: false`); where people choose their own email, use a role instead |
| `OIDC_ADMIN_CLAIM`, `OIDC_ADMIN_CLAIM_VALUES` | Optional: the same from a role or group the provider sends, e.g. `roles` and `HtmlServer.Admin` |
| `OIDC_REDIRECT_URI` | Optional: the callback, if the server can't tell its own address behind a proxy |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | Optional: where signing out ends up (default: the server's `/`) |
| `OIDC_SCOPES` | Defaults to `openid profile email`. Custom lists always include the [required `openid` scope](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) |
| `OIDC_SESSION_HOURS` | Optional: how long a browser stays signed in, default 12 |
| `OIDC_TOKEN_IDLE_DAYS` | Optional: an SSO user's API token stops working after this many days without signing in, default 30 (`0`: never) |

`serve` says `single sign-on: <issuer>` when it's on. In Docker, put these in the `--env-file`;
on Cloudflare, set them as the Worker's secrets.
If any of the three required settings is present, all three must be nonblank; otherwise
startup fails with the missing setting names. Unset all three to disable single sign-on.

## Microsoft Entra ID, step by step

1. *App registrations → New registration* (not *Enterprise applications*, which offers SAML):
   single tenant; redirect URI, platform **Web**: `https://YOUR-SERVER/api/oidc/callback`.
   Add `https://YOUR-SERVER/` as a second redirect URI, for after signing out.
2. *Certificates & secrets → New client secret*. Entra's secrets expire (two years at most):
   note when, and replace it before then.
3. *Token configuration → Add optional claim → ID → email*, so the ID token carries the email.
4. *App roles → Create app role*, e.g. `HtmlServer.Admin` (allowed member types: users/groups),
   then assign it in *Enterprise applications → html-server → Users and groups*. Prefer app
   roles to group claims: groups arrive as opaque ids, and stop arriving past 200 groups.
5. *Enterprise applications → html-server → Properties → Assignment required: Yes*, and assign
   the people or groups who may use html-server. Otherwise everyone in the tenant can sign in.
6. On the server: `OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0` (your tenant
   id, not `common`), `OIDC_CLIENT_ID` (the *Application (client) ID*), `OIDC_CLIENT_SECRET`,
   `OIDC_ADMIN_CLAIM=roles`, `OIDC_ADMIN_CLAIM_VALUES=HtmlServer.Admin`. Optionally
   `html-server config usernames email` and `config email-domains company.com`, so usernames
   are work email addresses.

The server has to reach the provider (`login.microsoftonline.com`); the provider never
connects to the server, so it can stay private.

## How it works

- **Signing in** is the authorization code flow with PKCE, a state and a nonce, through
  [openid-client](https://github.com/panva/openid-client): the provider is found by discovery
  and its ID token checked (signature, issuer, audience, expiry, nonce). Opening any page sends
  you to the provider and back to that page. Nothing of the provider's is kept: the server
  runs its own session, an HttpOnly, `SameSite=Lax` cookie whose id the database keeps only as
  a hash, for `OIDC_SESSION_HOURS`.
- **Accounts** are found by the provider's id for the person (its issuer and `sub`), which
  never changes. The first sign-in makes the account: with email usernames, their verified
  email (an existing account of that email, made before SSO, is taken over); otherwise a
  handle from their username or email (`ann.lee@company.com` → `ann-lee`; `ann-lee-2` if
  taken). Admins are decided then, from `OIDC_ADMIN_EMAILS` or the claim, and never changed
  by a later sign-in, so the provider's claims changing can't silently promote or demote
  anyone; change roles with the API. With email usernames, an account follows the
  provider's email if it changes.
- **The command line:** **Account** shows how to install it from this server
  (`npm install -g https://YOUR-SERVER/api/cli/html-server.tgz`), so nobody needs GitHub.
- **API tokens:** one per person, made on **Account** (shown once; a new one replaces the
  old). An SSO user's token stops working if they haven't signed in for
  `OIDC_TOKEN_IDLE_DAYS`, so people removed from the provider lose API access too; signing in
  again brings it back. Accounts that don't sign in through SSO (the first admin, claims-only
  accounts, service accounts made with `create-user`) keep their tokens as before.
- **Uploaded pages can't act as the viewer.** They're sandboxed, so their requests come from an
  opaque origin: the server ignores the session cookie on any request from another origin
  (except opening a page from a link), and on any change that doesn't come from this site's
  own pages. A page's own files go by its share link (`?from=<share id>`, which the server
  adds to a note's images and to an HTML page's `/assets/` links), since its own requests
  carry no sign-in; not signed in, a file comes only through the page whose link that is.
  The browser tests check this with a hostile page.
- **A token has to work.** A request with an `Authorization` header is let in only if its
  token is good (and a claims-only token only where it may go), never for having the header.
- **Signing out** (**Sign out** in the top bar, or on Account) ends the session, and the
  provider's too where it offers that (`end_session_endpoint`).
- **Still open without signing in:** `/healthz`, the site's own stylesheets and fonts,
  [claim links](users.md#tokens-from-a-github-workflow), which carry their own proof, and the
  command line's package (`/api/cli`).
- **Behind a proxy** that changes the address the server sees (it rewrites `Host`, or
  terminates TLS without sending `X-Forwarded-Proto`), set `HTML_SERVER_PUBLIC_URL` (see
  [Behind a reverse proxy](operations.md#behind-a-reverse-proxy)); `OIDC_REDIRECT_URI`'s address counts as
  the public one when that's set instead. Otherwise a signed-in browser's changes look as if
  they came from another site, and are refused.
- **Signed in, the browser needs no token:** a token saved in it from before (the claim
  page's **Sign in here**) is forgotten, so it can't stand in for the session once it's been
  replaced.

## Troubleshooting failed sign-ins

**Start with the first failure.** The callback clears its temporary sign-in cookie
when it returns the 502 page. Reloading it can give you a 400 with `cookie_missing`.
Open the original page to start a fresh sign-in. Each failed request has its own ID.

Search the server's stderr or [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
for `oidc_sign_in_failed`. In Docker, run
`docker logs --since 15m html-server 2>&1 | grep oidc_sign_in_failed`.
In the browser's Network panel, find the failed login or callback and copy only the
**X-Request-ID** response header. It matches `requestId` in the JSON event and on the
server's access line. The timestamp is UTC.

```json
{"event":"oidc_sign_in_failed","timestamp":"2026-12-15T14:03:20.123Z","requestId":"8e21ef83-bb48-422f-b6b6-f30e682ab12a","status":502,"stage":"authorization_response","category":"state_mismatch","oidcError":"ClientError","oidcCode":"OAUTH_INVALID_RESPONSE"}
```

`status` is the response HTML Server sent. When available, `providerStatus` is the
upstream HTTP status, `providerError` is a recognized OAuth error, and `oidcError` and
`oidcCode` identify the library failure. Read `stage` and `category` together.

| Stage | What to check |
| --- | --- |
| `discovery`, `authorization_request` | Verify the issuer, HTTPS connectivity and the provider metadata field named by `attribute`. A `networkCode` can point to DNS, TLS or a refused connection. |
| `cookie` | `cookie_missing` means no matching cookie arrived. It may have expired, been cleared, been blocked, or been set on another host. `cookie_invalid` means malformed data. `cookie_expired` means a cookie arrived past its recorded ten-minute deadline. |
| `authorization_response` | `state_mismatch` suggests a stale or mixed-up callback. `state_missing` or `code_missing` can mean a proxy dropped query parameters. `access_denied` can mean cancellation or provider policy. |
| `grant` | The library couldn't narrow the failure to a particular step of the code exchange. Check the library code or network error and the provider's logs around the same time. |
| `token_exchange` | For `invalid_client`, check the app ID, secret expiry and authentication method. For [`invalid_grant`](https://www.rfc-editor.org/rfc/rfc6749.html#section-5.2), start fresh and check the exact registered callback URL and [proxy settings](operations.md#behind-a-reverse-proxy). A provider 400 can reach this stage even with a valid cookie. `id_token_missing` means the provider didn't supply an ID token. |
| `id_token` | `claim` names the check that failed. Check issuer (`iss`), client ID (`aud`), the server clock (`exp`, `nbf`), or whether the provider returned the sign-in's `nonce`. |
| `account`, `session` | Check local username and verified-email rules, account conflicts, or database availability. |

If a second tab starts signing in while the first cookie is present, the server uses
a second cookie. It keeps at most two pending sign-ins. It uses
`client_secret_post` when both methods are offered, and `client_secret_basic` for
Basic-only providers or when the method list is [omitted from discovery](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata).
The failure events omit credentials, cookie contents, callback URLs, raw error messages
and claim values. Keep query strings out of proxy logs too. The supplied Worker config
enables [query-string redaction](https://developers.cloudflare.com/api/workers/methods/update/) for request logs and traces.
