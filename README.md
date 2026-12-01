# Zentro

AI-powered organization performance platform. It connects company goals (OKRs), KPIs, daily tasks and evidence to explainable performance scores. Built with viaSocket and hosted on Embarko.

- New to Zentro? Read the [user guide](docs/USER_GUIDE.md).
- What works today and what does not: [What is built and what is not](docs/WHAT_IS_BUILT.md).
- Progress log: [PROGRESS.md](PROGRESS.md).

## Tech stack

- **Backend:** Node.js 20, Express 5, TypeScript, SQLite (better-sqlite3, WAL mode), zod.
- **Frontend:** React 19, Vite, Tailwind CSS 4, TanStack Query, react-router 7.
- **Tests:** vitest (backend and jsdom frontend) and a real-browser (Chromium) check before each release.
- **Hosting:** Embarko (one app, one disk for the database).

## Run it locally

Needs **Node 20** (the build refuses other versions).

```bash
npm install
cp .env.example .env   # then fill in the values; never commit this file
npm run dev:server     # API on the port from .env
npm run dev:client     # web app with live reload
```

Or build and run it the way the server does:

```bash
npm run build
npm start
```

## Run the tests

```bash
npm test               # backend + frontend suites
npm run typecheck      # types for backend, frontend and tests
```

## How deploys and rollbacks work

Every change goes through a pull request. The required check **checks** (build, types, all tests) must be green before merging to `main`.

- **Deploy:** `scripts/embarko-deploy.sh <app-name>` builds and ships `main` to Embarko. After Embarko says "live", old and new copies of the app can both answer for a few minutes, so the script **keeps asking `/healthz` until twelve checks in a row (about 5 seconds apart) show only the new version**, for at most 6 minutes. Only then does it print `DEPLOY DONE`. If the limit is reached it says so and exits with an error: treat that as **not deployed**. (`scripts/wait-rollout.sh` is the waiting part; it can be run on its own.)
- **Rollback:** `scripts/embarko-rollback.sh <app-name> previous` puts the previous working version back without rebuilding (Embarko keeps the last 5 builds). A rollback does **not** roll the database back: the older code runs against today's data.
- The deploy token is read from the `DEPLOY_TOKEN` environment variable only. No secret is stored in this repository.

## Where the backups are

Zentro copies its database once a day and keeps the newest 14, plus one before every update that changes the database. The copies sit **on the same disk as the database**, so they protect against mistakes and bad updates, **not** against losing the server. They are never downloadable from the website. See [docs/RECOVERY.md](docs/RECOVERY.md) for how to check and restore them.

## More documentation

[architecture](docs/architecture.md) · [database design](docs/database-design.md) · [permission model](docs/permission-model.md) · [scoring](docs/scoring-architecture.md) · [API](docs/api-documentation.md) · [viaSocket integration](docs/viasocket-integration.md) · [M91 alerts](docs/m91-alerts.md) · [known limitations](docs/known-limitations.md)
