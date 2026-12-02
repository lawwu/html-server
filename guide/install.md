# Install and run

## Install the CLI

```bash
npm install -g github:lawwu/html-server#latest
```

From a clone, `npm link` does the same. `#latest` is the newest release; without it you get
the newest commit on `main`, which includes Dependabot's updates as soon as they merge,
before any release (see [Versioning](development.md#versioning)).

**From your own server,** with no GitHub access needed: every server offers the command line
it runs, as an npm package (`GET /api/cli` says where), so people install it from the
server they use:

```bash
npm install -g https://YOUR-SERVER/api/cli/html-server.tgz
```

That gets the version the server runs, and `html-server login` says when the two no
longer match, after the server is upgraded, with the same command to catch up. npm still
fetches the package's dependencies (`marked`, `yaml`, `openid-client`) from your npm
registry or its mirror. The served package leaves out the optional PostgreSQL driver: a
server on PostgreSQL installs from GitHub or runs the [Docker image](docker.md). The address
works without signing in, with [single sign-on](sso.md) on too, since npm can't
sign in and it's the same MIT code as here; the **Account** page and `/docs` show the
command with your server's address. A server on Cloudflare can't offer it (the Worker
has no copy of its own code to pack), and `/api/cli` gives the GitHub command instead.

## Start the server

**On the machine that runs the server**, start it:

```bash
html-server serve
```

The first time, with an empty database, it creates an admin named after your computer
account and signs the CLI in, so `html-server put page.html` works right away. Nothing
goes in your shell profile. The server binds to 127.0.0.1 by default; pass
`--host 0.0.0.0` only behind something like Tailscale. Its data lives in
`~/.html-server/artifacts.db` (`HTML_SERVER_HOME` moves the folder, `--db` uses another
file), outside the code, so reinstalling can't lose it. Or set `DATABASE_URL` to keep it
in [PostgreSQL](postgresql.md).

## Sign in from another machine

**On any other machine,** or as another user, sign in once:

```bash
html-server login
```

It asks for the server's URL and your token (typing is hidden), checks them and saves
them to `~/.html-server/credentials.json`, readable only by you. `html-server logout`
forgets them. For scripts and CI, `login --url URL --token TOKEN` skips the questions,
or `HTML_SERVER_URL` and `HTML_SERVER_TOKEN` override the saved login for one shell.

`html-server --help` lists every command, and `html-server help sync` (or
`sync --help`) shows one. Rather not install Node? Run the [Docker image](docker.md). Rather
not run a server? [Deploy to Cloudflare](cloudflare.md).
In Claude Code, `.claude/launch.json` has an `html-server` entry that starts it in the
browser pane.
