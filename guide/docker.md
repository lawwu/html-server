# Docker

## Run the image

Each release is also an image, **`ghcr.io/lawwu/html-server`**, on Debian 13 (trixie) and
Node 24, for amd64 and arm64, with the PostgreSQL driver built in. Its tags are the
version (`0.17.1`), the minor line (`0.17`) and `latest`, the newest release.

```bash
docker run -d --name html-server --restart unless-stopped \
  -p 127.0.0.1:8765:8765 -v html-server:/data ghcr.io/lawwu/html-server:0.17.1
```

- **Data** lives in the `/data` volume: the database, backups, and the login of the CLI
  inside the container. The server runs as the image's `node` user (uid 1000), so a
  folder mounted there instead of a volume must be writable by it.
- **The first start** on an empty volume makes an admin named `node` and signs the
  container's CLI in. For yourself, make an admin, then paste its token into **Upload** on
  the home page, or sign your own CLI in with it:
  ```bash
  docker exec html-server html-server create-user alice --admin   # prints the token once
  html-server login                                               # http://127.0.0.1:8765 and that token
  ```

## Configure and update the container

- **The port.** Inside its container the server listens on every interface, so `-p` can
  reach it; `-p 127.0.0.1:8765:8765` then publishes it to this machine only, like
  `serve`'s default. Publish it more widely only behind something like Tailscale.
- **Other commands** run in the container: `docker exec html-server html-server backup --keep 14`
  writes to `/data/backups`. Arguments after the image name replace the default
  `serve --host 0.0.0.0`, so to change how it serves, give the whole command:
  `… ghcr.io/lawwu/html-server:0.17.1 serve --host 0.0.0.0 --sandbox-allow allow-downloads`.
- **[PostgreSQL](postgresql.md):** add `-e DATABASE_URL=…`, or `--env-file` to keep the
  password out of your shell history. The data is then in PostgreSQL, not in `/data`.
- **Time zone.** Stats count days in the container's time zone, UTC unless you add
  `-e TZ=America/Los_Angeles`.
- **Health.** The image checks `/healthz` itself, so `docker ps` shows `healthy`.
- **Behind a reverse proxy** (an ingress, a load balancer): see
  [Behind a reverse proxy](operations.md#behind-a-reverse-proxy).
- **Updating:** back up, pull the new tag, and start a new container on the same volume;
  the database upgrades in place on startup:
  ```bash
  docker exec html-server html-server backup
  docker pull ghcr.io/lawwu/html-server:X.Y.Z
  docker rm -f html-server   # then the docker run above, with the new tag
  ```

`.github/workflows/docker.yml` builds the image from each release tag, runs it on both
architectures with SQLite and with PostgreSQL (`scripts/docker-smoke.sh`), and only then
publishes it. To build your own: `docker build -t html-server .` in a clone.
