# Deploying orch

The existing Vercel project deploys `web/`. Its `/api/*` rewrite needs an engine
URL; without `ORCH_ENGINE_URL`, it falls back to localhost, which Vercel rejects
with `DNS_HOSTNAME_RESOLVED_PRIVATE`.

## Portable engine container

Build from the repository root:

```sh
docker build -t orch-engine .
```

The image runs the compiled engine as a non-root user. It listens on `PORT`
(default 4317) and handles both SIGINT and SIGTERM. It includes panels, example
trees and curated demos, but no local database or credentials.

Configure these secrets on the container host:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Production Postgres connection string, using the provider's TLS settings |
| `ORCH_MASTER_KEY` | Stable 32-byte base64 key, generated once with `openssl rand -base64 32` |
| `ORCH_SECURE_COOKIES` | `1` for the HTTPS site; already the image default |
| `PORT` | Port assigned by the host, if different from 4317 |

Keep the master key across redeploys and back it up separately from the database.
Changing it without retaining the old version makes stored OpenRouter keys
unreadable. `ORCH_MASTER_KEYS` supports rotation; see the main README. Users
connect their own OpenRouter keys, so this service does not need a shared
`OPENROUTER_API_KEY`.

On a VPS, set `DATABASE_URL` and `ORCH_MASTER_KEY` in the shell or a private env
file, then run:

```sh
docker compose -f deploy/compose.yml up -d --build
```

The compose file binds the engine only to the host's loopback port. Put an HTTPS
reverse proxy in front of it. Disable response buffering for event streams and
allow long-lived requests. Allow up to 210 seconds for shutdown so an in-flight
model call can settle. A forced stop is recoverable from the event log, but a
call cut off mid-flight counts against the budget at its full reservation.

Use one engine replica for this deployment. Run ownership and job leases are
stored in Postgres, but live event subscriptions and steering notifications are
currently held in the engine process. Multiple HTTP replicas need shared event
delivery before they are supported here.

The health check is `GET /api/health`; it checks the database and returns
`{"ok":true}`. Verify it at the engine's public HTTPS URL before wiring Vercel.

## Connect the existing Vercel frontend

Set `ORCH_ENGINE_URL` in the Vercel project to the engine's public HTTPS origin,
for example `https://orch-api.example.com`, without a trailing `/api`. Set it for
Production and for any Preview environments that should use that backend.
Redeploy the frontend: Next.js captures this rewrite destination at build time.
Use separate preview databases and master keys when testing account changes.

Then verify `https://orch.victorarowo.com/api/health` and `/api/config`, followed
by sign-in and a capped run. Cookies stay on the frontend origin because the
browser talks to `/api` through the rewrite.

## Hosting all application compute on Vercel

Vercel now supports [Services](https://vercel.com/docs/services),
[container functions](https://vercel.com/docs/functions/runtimes/container) and
[Daemons](https://vercel.com/docs/daemons), currently in beta. An all-Vercel
deployment is feasible with a Next.js service, an API service, a continuously
running worker daemon, and hosted Postgres through a database provider.

The current combined API/worker service must first be split: API instances
should enqueue and steer work, while the daemon discovers runnable jobs and
executes them. Event delivery and stop signals must cross process boundaries.
Container functions alone scale down without traffic and cannot keep background
runs alive after a user leaves. Daemons do not provide persistent disk and are
currently production-only, so Postgres is still required and preview behavior
needs a separate plan. The portable Dockerfile can also package the worker once
that separation is implemented.

No Vercel production configuration is changed by these deployment files.
