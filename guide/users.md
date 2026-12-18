# Users and admins

Every user has one bearer token. It's shown once, at creation or reset, and the server
stores only its hash.

| Who | Can |
| --- | --- |
| Anyone (no token) | Browse, search and read public pages, their history and their comments |
| User | Upload pages, manage their own pages, invite [named collaborators](collaborators.md), comment where allowed and rotate their own token. Create [teams](teams.md) where team creation is open and delete teams they maintain. Add versions to their teams' pages and read team-only pages. Under open editing, also add versions to anyone's public pages |
| Admin | Everything a user can, plus feature and unfeature pages, create, list and delete users and reset their tokens, and delete any team and change its members (with `config teams admin`, only admins make teams). An admin can read every team's own pages, in the team or not, but not edit them, and needs an invitation to read someone else's private page |
| Claims-only | Make [claim links](#tokens-from-a-github-workflow) for new and ordinary users, and replace its own token. Nothing else: no pages, no reading, no user management, and no links for admins or other claims-only users. For CI: `create-user ci-bot --claims-only`, or `"claims_only": true` |
| Shell access to the server | `html-server create-user NAME [--admin]` and `reset-token NAME`, with no token needed: how the first admin is made, and how a lost admin token is recovered |

**Signing in.** There are no passwords or login screen; the token is the credential.
- **The CLI** keeps it in `~/.html-server/credentials.json` after `login` (or after the
  first `serve` on the server's own machine).
- **curl, scripts and agents** send it as `Authorization: Bearer <token>`.
- **In a browser,** reading needs no sign-in. To upload, comment or change pages, paste the
  token once: into **Upload** or **Select** on the home page, or **Sign in to comment** on
  a review page. It's kept in that browser's storage for this site only, out of reach of
  the sandboxed pages. Or paste it into **Sign in** in the menu at the top right. While it's
  there that menu says who you're signed in as, with **Sign out** to forget it. The token
  still works elsewhere until you replace it (`POST /api/me/token`).
  Tabs in the same browser follow a change of account. An open editor reloads for
  the new reader. Drafts saved on the device stay with the account that wrote them.

**A new user:** an admin runs `html-server create-user bob` (on the server) or
`POST /api/users`, and sends bob the token over a private channel; bob runs
`html-server login` once. **A lost token:** an admin runs `POST /api/users/NAME/token`, or
anyone with shell access runs `reset-token NAME`; the user's pages are kept. If a token
leaks, `POST /api/me/token` replaces it.

## Tokens from a GitHub workflow

People can get their own token by running a workflow in a GitHub repo, signed in as
themselves: no admin hands it over, and it never appears in the job's log. The workflow asks
the server for a **claim link** for the GitHub login that started the run
(`POST /api/users/NAME/claim`), which makes that user if there isn't one. It
writes the link to the run's summary. The person opens it and presses **Show my token**; the
server then makes the token and shows it once, with **Sign in here** for that browser and
`html-server login` for the CLI. The link works once, for 15 minutes (`CLAIM_LINK_MINUTES`
in `src/config.js`). A new link replaces an unused one, and the person's old token works
until they use it. Opening the address doesn't use it up (the button does), so a chat app's
link preview can't. An admin can make one by hand with `html-server claim-link NAME`.

Put this in each deployment's **private** repo, as `.github/workflows/html-server-token.yml`,
with an [environment](https://docs.github.com/actions/deployment/targeting-different-environments)
holding the server's address (a variable, `HTML_SERVER_URL`) and a **claims-only** token (a
secret, `HTML_SERVER_CLAIMS_TOKEN`), made on the server with
`html-server create-user github-ci --claims-only` (or `docker exec html-server html-server …`).
For several deployments, add one file per deployment, each
naming its own environment.

```yaml
name: Get my html-server token
on: workflow_dispatch
permissions: {}
jobs:
  link:
    runs-on: ubuntu-latest
    environment: html-server
    steps:
      - name: Make a one-time link
        env:
          SERVER: ${{ vars.HTML_SERVER_URL }}
          CLAIMS_TOKEN: ${{ secrets.HTML_SERVER_CLAIMS_TOKEN }}
          ACTOR: ${{ github.actor }}
          RUNNER: ${{ github.triggering_actor }}
        run: |
          if [ "$ACTOR" != "$RUNNER" ]; then
            echo "::error::Start a new run yourself: re-running someone else's run makes a link for them."
            exit 1
          fi
          # Two steps, not curl | jq: GitHub runs this without pipefail, so a refusal would pass.
          reply=$(curl -fsS -X POST -H "Authorization: Bearer $CLAIMS_TOKEN" "$SERVER/api/users/$ACTOR/claim")
          path=$(jq -er .claim_path <<< "$reply")
          {
            echo "### Your html-server token"
            echo
            echo "[Open this link]($SERVER$path) within 15 minutes and press **Show my token**. It works once."
          } >> "$GITHUB_STEP_SUMMARY"
```

- **Who can get a token:** anyone who can run workflows in that repo (write access). The
  username is their GitHub login, lowercased (with GitHub sign-in on an email server, their
  GitHub email; below).
- **Keep the repo private.** Without GitHub sign-in, anyone who can read the run can open the
  link before its owner does. If that happens, the owner sees "used or expired" and runs it
  again, and opening the new link replaces the token the other person saw. With GitHub
  sign-in, the link is useless to anyone else.
- **Values go through `env`,** never pasted into the script, so a login can't inject shell
  commands, and GitHub masks the secret in the log.
- **The claims-only token is the secret to guard.** It can't publish, read or manage users,
  and it can't make links for admins, but it can make a link for any ordinary user, and
  whoever opens that link gets the account. If it may have leaked, replace it
  (`POST /api/me/token` with it, or `reset-token github-ci` on the server). An admin's token
  works here too, but would put an admin's powers in CI. With GitHub sign-in on, a link it
  makes is good only for the GitHub account it names, so a leaked token can't hand anyone
  else an account.

### GitHub sign-in: the link works only for its owner (recommended)

Without it, a claim link works for whoever opens it first. With a **GitHub OAuth app** set up
on the server, the link is for a GitHub account, and the claim page asks the person to
**Continue with GitHub**. Only someone signed in to GitHub as that account gets the token;
anyone else sees "This link isn't for you", and the link stays good for its owner. Reading
the run's log then gets an attacker nothing.

1. **Make the app**, one per deployment, under your organization (Org settings → Developer
   settings → OAuth Apps → New OAuth App) or your own account:
   - *Application name:* what people see when GitHub asks them to authorize it, like `HTML Server (prod)`.
   - *Homepage URL:* the server's address.
   - *Authorization callback URL:* the server's address plus `/api/claim/callback`, exactly,
     e.g. `https://html.example.com/api/claim/callback`.
   - Leave *Enable Device Flow* off. Register it, copy the **Client ID**, and generate a
     **client secret** (shown once).
2. **Give both to the server** as `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: in Docker's
   `--env-file`, the service's environment, or the Worker's secrets (`npx wrangler secret put`).
   `serve` says `claim links: GitHub sign-in` when they're set. `GITHUB_CALLBACK_URL` overrides
   the callback if the server can't tell its own address behind a proxy; `GITHUB_URL` and
   `GITHUB_API_URL` point it at GitHub Enterprise Server.
3. Nothing else in GitHub: the workflow above works unchanged.

What happens:

- **Who it is.** The server asks GitHub for the person's login, numeric id and email
  addresses (the `user:email` permission, which GitHub asks them to allow once), and revokes
  GitHub's token straight after. Nothing else is read, and nothing of GitHub's is kept.
- **One account per GitHub account.** An account is tied to the GitHub account's numeric id,
  which never changes, so a renamed login or a changed email is still the same account here,
  and its token is replaced, not added to. An account made before, not yet tied to GitHub, is
  taken over by the GitHub account of the same name; an admin's or a claims-only account never is.
- **Email usernames.** On a server with `config usernames email`, the username is the person's
  GitHub email: verified, at an allowed domain (`config email-domains company.com`), their
  primary one if it qualifies. If it changes on GitHub, their account here is renamed to it
  the next time they claim a token, with their pages. An address that already belongs to
  another account is refused, not merged; ask an admin.
- **The way back must be in the same browser.** The sign-in starts with a cookie that only
  the browser that pressed **Continue with GitHub** has, so a link to the callback sent to
  someone else does nothing.
- **Your server needn't be public.** GitHub sends the person's browser back to it; GitHub
  never connects to it. The server does need to reach `github.com` (and `api.github.com`).

For local testing, make a separate app with the callback `http://localhost:8765/api/claim/callback`.

Admins can feature public and team pages and their own private pages. An admin
needs a [named role](collaborators.md) on another person's private page, with the same
permissions as any other invited account. An existing admin can create another admin through the API
(`"admin": true` when creating a user). You can also create one from the shell.
There's no way yet to promote an existing user.

**Usernames: handles or emails, per deployment.** By default usernames are short handles
(`alice`). For a deployment where they should be email addresses, run
`html-server config usernames email` once; new users must then be valid addresses
(trimmed and lowercased). Because pages are public by default, **email addresses are
masked for anyone not signed in** (`bob@…`); turn that off with `MASK_EMAILS_FOR_ANONYMOUS`
in `src/config.js`.
