# Running a server

## Backups and updating

**Back up** with one command. It's safe while the server is running (SQLite takes a
consistent snapshot without writing to the live file), and the copy is checked before it
reports success:

```bash
html-server backup                  # → ~/.html-server/backups/artifacts-<date-time>.db
html-server backup /mnt/nas/        # or any folder or file path; never overwrites
html-server backup --keep 14        # then keep only the newest 14 in the backups folder
```

Backups are readable only by you, and `--keep` deletes only its own timestamped files. For
a nightly backup, run `html-server backup --keep 14` from cron or launchd. **Restore** by
stopping the server, copying a backup over `~/.html-server/artifacts.db`, and starting it
again. On [PostgreSQL](postgresql.md), back up with `pg_dump` instead.

**Update a deployment:**

1. `html-server backup`
2. `npm install -g github:lawwu/html-server#vX.Y.Z` (or `git checkout vX.Y.Z` in an
   `npm link`ed clone; `html-server deploy cloudflare` again for Cloudflare; for Docker,
   see [Docker](docker.md)).
3. Restart the server with the same flags. On startup it upgrades the database in place;
   so far every change has only added columns and tables.
4. `html-server --version`, then open a few pages.

To roll back, reinstall the previous tag and restart. Older versions ignore columns they
don't know about. Restore the backup only if the data itself went wrong.

## Webhooks

An admin can have the server tell Slack, Discord, ntfy or any address when a page is
published, commented on, or opened by a [limited link](managing-pages.md#limited-links):

```sh
html-server webhooks add https://hooks.slack.com/services/T000/B000/XXXX
html-server webhooks add https://ntfy.sh/our-pages --events comment.added
html-server webhooks add https://example.com/hook --all-pages --secret "$HOOK_SECRET"
html-server webhooks                 # each, with how its last request was answered
html-server webhooks test 1a2b3c4d
html-server webhooks rm 1a2b3c4d
```

Each event is one POST, sent once, with a 5-second limit. A webhook that is down fails
nothing. Slack and Discord addresses get their own `{text}` / `{content}` message, ntfy gets
one line of text, and any other address gets the whole event as JSON: `event`
(`page.published`, `comment.added`, `link.opened`), `at`, `page` (`name`, `title`, `url`,
`visibility`, `owner`), `version`, `url`, `text`, and `by`, `note`, `comment` or `link` as
fits. `--format` picks one. **A webhook hears only of public pages** unless it was added with
`--all-pages`: a channel shouldn't learn a private page's title because the site has a
webhook. With `--secret`, each request carries `X-HTML-Server-Signature: sha256=<HMAC-SHA256
of the body>`. Links in events use `HTML_SERVER_PUBLIC_URL` when set, else the address the
server was last reached at. Over HTTP: `GET`/`POST /api/webhooks`,
`DELETE /api/webhooks/<id>`, `POST /api/webhooks/<id>/test`.

## Behind a reverse proxy

Most deployments sit behind something that terminates HTTPS: nginx, Caddy, a cloud load
balancer, a Kubernetes ingress. The server works out its own address from each request's
`Host` header and `X-Forwarded-Proto`, which is right when the proxy passes both on. When it
doesn't (it sends its own backend host name, or drops the scheme), tell the server its
public address:

```bash
HTML_SERVER_PUBLIC_URL=https://pages.company.com html-server serve --host 127.0.0.1
```

It's used for the addresses the server writes (claim links, the install command on
**Account** and `/docs`, sign-in and sign-out) and, with single sign-on, to recognize the
site's own pages when a signed-in browser makes a change. Only its scheme, host and port
count. `X-Forwarded-Host` is never used: anyone can send it, and a cache in front could keep
a page written for an address of their choosing. Page views count each client by the first
address in `X-Forwarded-For`.

`/api/search` needs no sign-in, so it takes only so many searches a minute from one client:
300 from one address, or 900 by one signed-in user, and past that a 429 with `Retry-After`.
For that count the server needs each client's own address. When a request comes from a
private address (`127.0.0.1`, `10.…`, `172.16.…` to `172.31.…`, `192.168.…`, and IPv6's
`::1`, `fc00::/7` and `fe80::/10`), it is taken to be a proxy's, and the client is the last
address in `X-Forwarded-For` that isn't private: each proxy adds the address it heard from
at the end, so that one was written by your proxy, and anything a client sent itself comes
before it. So the proxy has to send the header (nginx: `proxy_set_header X-Forwarded-For
$proxy_add_x_forwarded_for;`; Caddy and most load balancers do unasked), or everyone
without a sign-in shares the proxy's count. A request from any other address is counted
under that address and its `X-Forwarded-For` is ignored, so a proxy with a public address
of its own (a CDN in front of a server on the open internet) is one client to the server:
let only the proxy reach the server, over a private network. The count is kept in memory,
so a restart clears it and each server process keeps its own.

## Replacing an existing page service

If pages are already being served at `/pages/{slug}` by another service, this server can
take over without breaking any links:

1. **Import the existing pages.** Each keeps its file name, so `/pages/showstopper-timeline`
   serves `showstopper-timeline.html` exactly as before. Re-running is safe: unchanged
   files are skipped and changed ones become new versions.

   ```bash
   html-server import /path/to/current/pages
   ```

2. **Try it on a spare port with a backup database** while the current service keeps
   running, and check a few old links:

   ```bash
   review_home=$(mktemp -d)
   html-server backup "$review_home/artifacts.db"
   HTML_SERVER_HOME="$review_home" html-server serve --host 127.0.0.1 --port 8766
   ```

3. **Switch over.** Stop the current service, then start this one on the same host and
   port, e.g. `html-server serve --host 0.0.0.0 --port 8080` (or `--host 127.0.0.1` behind
   a reverse proxy; the proxy config doesn't change).

Pages are rendered sandboxed, so a page that relied on reading cookies or local storage,
or on calling its old service's API, will need a look. Plain HTML, CSS and JavaScript pages
behave the same.
