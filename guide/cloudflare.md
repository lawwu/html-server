# Deploy to Cloudflare

## Deploy a Worker

HTML Server runs anywhere Node 24 runs. It can also run on **Cloudflare Workers**, with no
server to look after: one command from a clone of the repo (Node 24 and a Cloudflare
account; the free plan is fine):

```bash
html-server deploy cloudflare
```

That signs you in to Cloudflare if needed (Wrangler, Cloudflare's CLI, opens the browser;
you approve there), deploys, and on the first deploy creates the admin (your login name,
or `--user NAME`) with a fresh token, stores it as the Worker's `ADMIN_TOKEN` secret, and
signs this CLI in to the new URL. Run it again to deploy a new version: data, users and
tokens stay. (If it can't read the Worker's secrets to tell a first deploy from a later
one, it stops there rather than replace the admin token.) `--name NAME` deploys a
second, separate server. Everything else (the CLI,
MCP, the API, `sync`) works the same against the `https://….workers.dev` URL; on another
machine, `html-server login --url URL`.

## Team creation

To restrict team creation to admins, include this binding in the `wrangler.toml` used
to deploy the Worker. Set it before upgrading if you want to keep admin-only creation.

```toml
[vars]
HTML_SERVER_TEAM_CREATION = "admin"
```

The Worker saves the setting in its Durable Object database. Set the binding to
`"anyone"` and redeploy to reopen creation. A fresh database defaults to `"anyone"`.
Redeploying without the binding keeps the database's current setting. Maintainers can
delete their teams in either mode.

## Counting searches

To count what is searched for and what found nothing (see Searches under
[The site](site.md#usage-and-activity)), include this binding and redeploy:

```toml
[vars]
HTML_SERVER_TRACK_SEARCHES = "on"
```

Set it to `"off"` and redeploy to stop. Redeploying without the binding keeps the
database's current setting.

## Storage and runtime

How it fits: a Worker hands every request to one Durable Object that keeps the whole
database in its built-in SQLite (with the same full-text search) and runs the same request
handler as `serve`. The Cloudflare parts are only `cloudflare/` and `wrangler.toml`; the
rest of the code doesn't depend on Cloudflare.

- **Limit:** a Durable Object's SQLite holds up to 2 MB per row, so on Cloudflare each
  upload (a page version, notebook or image) is limited to 1.9 MB, with a clear error
  over it, before the rest of a bigger upload is read. The Node server takes 16 MB.
- **Dates** are formatted in UTC there.
- **Your own domain:** add `routes` to `wrangler.toml` (Cloudflare's docs: Custom Domains).
- **Try it locally first:** `npm run cf:dev` runs it in Cloudflare's local runtime.
- **Moving data:** `sync` and `import` re-upload a folder to any server, so moving between
  a Node server and Cloudflare is a re-sync.

If first-deploy token verification fails, the CLI preserves its existing sign-in and exits
with an error. The new token is kept privately in `HTML_SERVER_HOME/deploy-credentials.json`
(default `~/.html-server/deploy-credentials.json`) for recovery; that file is removed after
successful verification. No token is replaced when secret discovery fails.
