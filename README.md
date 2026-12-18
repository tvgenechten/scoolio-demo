# Scoolio — public demo

The sandbox demo of **Scoolio**, the communication platform between a school, its teachers and
parents that our team built as a school project:
[`itfactory-tm/SWE2627-School03`](https://github.com/itfactory-tm/SWE2627-School03). That
repository is private, so the app itself is not in here: it is the `scoolio` submodule, pinned
to the `demo` branch of [our fork](https://github.com/tvgenechten/SWE2627-School03), which adds
what a sandbox needs to the app (the `Demo` environment, the banner and the tour).

A visitor of our portfolios clicks **Try the demo**, picks a role and gets **a school of their own**:
a complete Scoolio, filled with fictional data, that nobody else can see and that is erased an hour
later. Why it is built this way is [ADR-0048](https://github.com/tvgenechten/SWE2627-School03/blob/demo/docs/adr/0048-a-public-demo-runs-one-stack-per-visitor.md) in the app.

```
Portfolio ──"Try the demo" (?ref=tibo)──> scoolio-demo.tiboit.org      landing, role picker, Turnstile
                                              │ POST /start
Cloudflare ──tunnel──> demo server ──> orchestrator (:8080, the only way in)
                                        ├── landing host        landing page and /start
                                        ├── scoolio-demo-s1..s10.tiboit.org, one per slot
                                        │     ├── /demo/*        enter, status, extend, reset, role
                                        │     ├── /authorize, /u/login, /oauth/token, /v2/logout
                                        │     │                  the slot's identity provider (scoolio/e2e/fake-auth0)
                                        │     └── the rest       the slot's web container, WebSockets too
                                        └── pool                 docker compose -p demo-sN up / down -v
Each slot (sandbox/compose.yml): web → api → db, storage ×2, rabbitmq, photo-worker, transcoder
Shared: libretranslate (keeps no text), cloudflared, orchestrator
```

| Folder | What is in it |
| --- | --- |
| [`compose.yml`](compose.yml) | The server: orchestrator, the shared translator and the tunnel |
| [`sandbox/compose.yml`](sandbox/compose.yml) | One visitor's sandbox, derived from `scoolio/e2e/docker-compose.yml` |
| [`orchestrator/`](orchestrator) | The pool of slots, the gateway, the seeding, and the landing page |
| [`local.compose.yml`](local.compose.yml) | The same server on a laptop, with two slots |
| `scoolio/` | The app, as a submodule (private) |
| [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) | Tests, and on `main` builds every image and deploys |

## How a visit goes

1. The landing page sends the role, the language, the `ref` and the Turnstile answer to `POST /start`.
2. The orchestrator checks the challenge, hands over a slot that is already **warm** (started and
   seeded) and answers a one-time link to that slot's host, good for two minutes.
3. The link sets the `demo_owner` cookie (HttpOnly) on the slot's host. **Without that cookie the
   slot answers nobody**: a page leads back to the landing page, `/demo/*` answers 410.
4. The SPA signs in at its "provider", which is the orchestrator on the same host: it signs the
   owner in as the chosen role, with a token signed by the key of this sandbox alone.
5. The banner shows the time left. **Switch role** changes the role at the orchestrator and signs
   out; the next sign-in is the new role. **Start over** gives the visitor a fresh slot.
6. After 60 minutes, or 20 without a request, the slot is removed with `down -v` and warmed again
   with a new key, so the previous visitor's tokens no longer open anything.

One address holds one sandbox at a time: starting again from the same address hands back the
same one. A visitor who finds every slot taken is told how long to wait, and the landing page
tries again by itself.

## Limits

| What | Limit | Where |
| --- | --- | --- |
| Sandboxes at once | 10 (`MAX_SLOTS`), 2 kept warm (`WARM_SLOTS`) | `compose.yml` |
| Visit | 60 min (`TTL_MINUTES`), +30 once; 20 min idle (`IDLE_MINUTES`) | `compose.yml` |
| One video | 200 MB (`Uploads__MaxVideoBytes`) | `sandbox/compose.yml` |
| Photos and videos stored | 3 GB, then the sandbox is removed | `orchestrator/main.ts` |
| Memory | about 1–1.3 GB per sandbox, 3 GB for the translator | `sandbox/compose.yml` |

The help assistant is off, and no mail leaves: `Mail__SmtpHost` is empty. The webshop pays
through the Stripe sandbox, with test card `4242 4242 4242 4242`; the orchestrator refuses to
start with anything but an `sk_test_` key.

## Setting up the server (once)

1. **Server.** A 16 GB Ubuntu server, e.g. Hetzner CX43. Run
   [`deploy/scripts/bootstrap-vps.sh`](https://github.com/tvgenechten/SWE2627-School03/blob/demo/deploy/scripts/bootstrap-vps.sh) of the app as for the main VPS
   (`--ssh-from any`, or the WireGuard variant), then enable ufw. Nothing listens publicly.
2. **Tunnel.** In Cloudflare Zero Trust create a tunnel `scoolio-demo` and copy its token. Give it
   public hostnames `scoolio-demo.tiboit.org` and `scoolio-demo-s1.tiboit.org` … `scoolio-demo-s10.tiboit.org`,
   all to `http://orchestrator:8080`. **No Access application** on these hosts: the demo is public.
3. **Turnstile.** Add a widget for `scoolio-demo.tiboit.org` and copy its site key and secret.
4. **Optional:** a WAF rate-limiting rule on `scoolio-demo.tiboit.org/start`, e.g. 10 a minute per IP.
5. **GitHub.** The `deploy` workflow needs these in the `demo` environment of this repository,
   except `SCOOLIO_TOKEN`, a repository secret because the tests need it too:

   | Name | Kind | Value |
   | --- | --- | --- |
   | `SCOOLIO_TOKEN` | secret | a fine-grained token with read access to the contents of `tvgenechten/SWE2627-School03`, for the submodule |
   | `DEMO_HOST`, `DEMO_SSH_KEY`, `DEMO_KNOWN_HOSTS` | secret | the server, the deploy key `bootstrap-vps.sh` set up, and `ssh-keyscan` of the server |
   | `DEMO_CLOUDFLARED_TOKEN` | secret | the tunnel's token |
   | `DEMO_TURNSTILE_SECRET` | secret | the Turnstile secret |
   | `DEMO_STRIPE_TEST_KEY` | secret | an `sk_test_` key of the Stripe sandbox |
   | `DEMO_TURNSTILE_SITEKEY` | variable | the Turnstile site key |
   | `DEMO_REFS` | variable | the portfolios, below |

6. **Packages.** After the first deploy, check under the account's packages that `scoolio-demo/api`,
   `web` and `transcoder` are **private**: they hold the app's code. The server logs in to pull
   them, so private costs nothing. The orchestrator's package may be public.

## Updating the app

The submodule follows the fork's `demo` branch, which is `develop` with the demo's pull requests
merged in. Move it with `git submodule update --remote scoolio` and commit; once those pull
requests are merged, point it at `develop` with `git submodule set-branch -b develop scoolio`.

## Linking from a portfolio

Each portfolio gets a key in `DEMO_REFS`, so the demo can lead the visitor back to it:

```json
{ "tibo": { "url": "https://tibo.example/", "label": "Tibo's portfolio" } }
```

```html
<a href="https://scoolio-demo.tiboit.org/?ref=tibo">Try Scoolio live →</a>
```

A `ref` names a portfolio and never carries an address, so the demo cannot be made to send
anybody elsewhere; an unknown `ref` shows no link back.

## Run it locally

Clone with the submodule (`git clone --recurse-submodules`, which needs access to the app's
repository), build the images, make a certificate for `*.localhost`, and start the server with
two slots:

```bash
docker build -t scoolio-api:demo scoolio/backend
docker build -t scoolio-transcoder:demo --target transcoder scoolio/backend
docker build -t scoolio-web:demo scoolio/frontend
mkdir -p .certs && openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:scoolio-demo.localhost,DNS:scoolio-demo-s1.localhost,DNS:scoolio-demo-s2.localhost' \
  -keyout .certs/key.pem -out .certs/cert.pem
ORCHESTRATOR_IMAGE=scoolio-orchestrator:demo API_IMAGE=scoolio-api:demo WEB_IMAGE=scoolio-web:demo \
  TRANSCODER_IMAGE=scoolio-transcoder:demo LANDING_HOST=- SLOT_HOST_TEMPLATE=- TURNSTILE_SITEKEY=- \
  TURNSTILE_SECRET=- CLOUDFLARED_TOKEN=- \
  docker compose -f compose.yml -f local.compose.yml up -d --build
```

Open `https://scoolio-demo.localhost` and accept the certificate, then once more on the slot's
host. The first slot is ready about a minute after the start; `docker logs -f scoolio-demo-orchestrator-1`
says when. Remove everything with `docker compose -p demo-s1 down -v`, `-p demo-s2`, and
`docker compose -f compose.yml -f local.compose.yml down -v`.

The orchestrator's own tests need no Docker: `cd orchestrator && npm ci && npm test`.

## The seed photos

`orchestrator/seed/photos` holds abstract gradients made with ffmpeg, so the demo shows no person
and has no licence to keep. Replace them with stock or generated pictures of classrooms, trips
and crafts (no recognisable child) for a livelier demo; keep them 1600×1200 JPEGs, or change
`PHOTO_SIZE` in `seed.ts`.

## Risks, knowingly taken

- The orchestrator holds the Docker socket, which is root on this server. It has no
  dependencies, passes no visitor input to a command, and runs nothing through a shell; the
  server holds nothing but demos. `shortcut: one process with the socket; split it into a public
  gateway and an internal manager if the demo server ever hosts anything else.`
- The pool lives in memory, so restarting the orchestrator (a deploy) ends every visit.
- Each slot's test-issuer key opens every account of that slot. It is made with the slot,
  known only to the orchestrator and that slot's API, and the API refuses it outside `Demo`.
