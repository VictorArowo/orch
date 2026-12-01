# Deploying orch

The root `vercel.json` deploys the Next.js frontend and an API container. Runs
execute in on-demand functions triggered by Vercel Queues; there is no
always-on daemon. All application processes share hosted Postgres. The Docker
image also runs independently on a VPS or another container host.

## Vercel on free plans

Keep the Vercel team on **Hobby** and the database on **Neon Free**. Do not upgrade
or enable a paid database plan. Hobby stops or restricts usage at its limits
instead of billing overages. This is suitable for light use, not a promise of
unlimited uptime. OpenRouter model calls still use each user's paid API balance
and the run's spending cap.

Vercel Queues includes 1,000,000 operations on Hobby. Compute, database and queue
quotas still apply. Check the current [queue limits](https://vercel.com/docs/queues/pricing)
and [Hobby limits](https://vercel.com/docs/plans/hobby). A continuously running
worker would consume idle memory quota; this deployment does not create one.

Use Vercel CLI 68 or newer. Set the project root directory to the repository
root (clear the old `web` setting), then deploy from here. The service roots are
specified in `vercel.json`: `web/` for Next.js and `.` for the API.

- `/api/*` routes to `orch api`, which handles accounts, planning, runs and SSE.
- Other requests route to Next.js. Its build sets `ORCH_VERCEL_SERVICES=1` to
  disable the development localhost proxy.
- The private `/internal/queue` function consumes the `orch-runs` topic in `iad1`.
  At most two messages execute concurrently, with a 300-second function limit.
- A daily, authenticated `/internal/recover` cron repairs missed wakeups and
  expired messages after outages. Normal dispatch happens immediately; cron
  does not drive individual steps.

Attach Neon Free through Vercel Marketplace and set these Production variables:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Shared Postgres URL, with TLS |
| `ORCH_MASTER_KEY` | Stable 32-byte base64 encryption key; generate once |
| `ORCH_QUEUE` | `vercel` to enable durable dispatch from the API container |
| `CRON_SECRET` | Random secret authenticating the recovery cron |

All services receive the same deployment environment. The image already sets
`ORCH_SECURE_COOKIES=1`; no shared OpenRouter key is needed. Never regenerate the
master key on redeploy. Vercel authenticates queue traffic through OIDC.

```sh
npx vercel@68 link --project orch
npx vercel@68 deploy --prod
```

Run transitions and dispatch records commit in one SQL transaction. Publication
is awaited, with an idempotency key; failures leave a pending record. The runs
list, event stream reconnect and daily recovery retry dispatch. Queue callbacks
use SQL job leases, so duplicate deliveries do not bypass concurrency or budgets.
A callback acknowledges only after work completes, pauses, or its continuation
has been published successfully.

Each invocation stops taking new work after 60 seconds and lets current calls
settle. At 240 seconds it aborts any remaining calls, conservatively charges their
reserved maximum and returns the jobs for retry. That leaves time to close the
database and publish the next invocation within Hobby's 300-second limit. A hard
crash leaves leases that expire after 30 seconds. Paused runs do not keep invoking
functions. Streams tail Postgres and reconnect with `Last-Event-ID` after 25 seconds.

Services, container functions and Queues are beta. Use an isolated database and
master key for previews; never give untrusted previews production credentials.
Without preview secrets, frontend builds work but the API fails startup.

After deployment verify `/api/health`, `/api/config`, sign-up/sign-in, queue
delivery and a capped run. `/internal/queue` must remain private, and recovery
must reject requests without the cron secret. Deploy again after changing env
variables to update the containers.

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
allow streaming requests. Allow 30 seconds for graceful shutdown. A call cut
off mid-flight counts against the budget at its full reservation, since the
provider may still bill it.

The compose file explicitly runs `orch serve`, combining API and worker for
simple portable hosting. The image itself defaults to `orch api` so a platform
that ignores command overrides cannot accidentally start background workers. To separate them, run the image with `node dist/cli/main.js api` and
`node dist/cli/main.js worker` in separate containers against the same database
and master key. Multiple API replicas and workers share events and SQL leases.
Workers expose only `/api/health`, not the account API.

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
