# BayMuster

BayMuster is a mass-care dispatch board for a county emergency operations center. During a wildfire evacuation it places households with medical needs into the shelters that can actually take them: powered oxygen bays, ADA cots, dialysis transfers, service-animal bays. It reserves the bay before anyone travels, and hands each shelter a list of tokens and equipment with no names on it.

Everything here is a tabletop drill on synthetic households in Sonoma County, California. Built for the AWS Amplify Your Ideas hackathon, category `#social-good`.

## Built with the AWS Amplify skill

The app was built by a coding agent working from the official AWS `aws-amplify` agent skill (installed locally via AWS Agent Toolkit rather than redistributed in this MIT repository).

| Step | Receipt |
|---|---|
| Install | `aws agent-toolkit add-skill --skill-name aws-amplify --agent claude-code --region us-east-1 --no-sign-request` |
| Installed version | `v3` (`.aws-skill-metadata`), `SKILL.md` SHA-256 `14ff3d0279a0b3cd783ef6f13881cd97fbfe05a9ff7fe2bf0679a6974cfff551`, 98 reference files |
| Local build | `npm test`: 42 backend tests, the production build, 65 site tests, on PostgreSQL 17.6 with PostGIS 3.5.3 |
| Hosted deploy | **Live on Amplify Gen 3 Basic (`$0/mo`):** [`https://preview-c4zn--baymuster.amplify.app`](https://preview-c4zn--baymuster.amplify.app) · initial deploy `qbb64q0qqm` (`preview`, `us-east-1`): 11 migrations applied in 33s on PostgreSQL 17.9 + PostGIS 3.5.6 + `btree_gist` 1.7, `aws amplifygen3 db lint` returned 0 rows, `logs-config` `null` (0% CloudWatch/S3 log delivery), hosted DB `18.49 MB` (`1.8%` of 1 GB-month cap), browser 10-preview benchmark median `374 ms` / slowest `604 ms`, isolated Shelter A intake handoff verified (`6` tokens, `0` private fields). |

What the skill changed in this repository:

- **A local backend of our own.** `references/backend-available.md` says the Amplify local stack's image has no PostGIS, while the hosted allowlist does. So [`packages/local-backend`](packages/local-backend) runs the same migrations on real PostgreSQL 17 with PostGIS and answers the same `/auth` and `/rest/rpc` contract. The site is built once and runs against either.
- **Extensions the hosted way.** `create extension ... with schema extensions cascade`, from `references/backend-postgres-best-practices.md` ([first migration](migrations/20261217200100_extensions_and_schemas.sql)).
- **Migration names and checksums.** Files are `<14-digit UTC timestamp>_<description>.sql` and an applied file never changes, from `references/backend-migrations-create.md`. The local runner refuses both mistakes the way the hosted one does.
- **Access rules in the migrations.** Every table gets its grants, row level security and policies with `(select auth.uid())`. Elevated functions live only in the `private` schema with a pinned `search_path`, from `references/backend-auth-grants-rls.md` and `references/backend-auth-policies.md`. Tests assert each rule.
- **An index under every foreign key**, from `references/backend-postgres-best-practices.md`, with a test that fails when one is missing.
- **Routes and the single-page fallback** in [`amplify.jsonc`](amplify.jsonc), from `references/core-routes.md`.

## What it does

- **Drill replay at `/`.** Opens with no sign-in and reads with JavaScript off. 24 households, 6 shelters, one fire perimeter with a 1.5 km warning buffer. The planner places 19 of the 20 households inside the buffer, which is the most the equipment allows, and names the one it cannot place with the reason.
- **Live drill.** One click gives you a private copy. Close a shelter or drag the fire perimeter and the plan redraws. Diversions that keep a scarce bay free for the only household that fits it are drawn in blue.
- **Confirm dispatch.** Until you confirm, the plan is a proposal and nothing is reserved. Confirming locks every bay of every household's bundle in one transaction. Two dispatchers cannot take the same bay.
- **Shelter intake desk.** Every receiving shelter gets its own one-time link. Each desk sees its own arrivals as tokens and equipment. No names, addresses or case notes reach it.
- **Boarding pass.** Every placed household gets its own one-time link, and sees its own shelter, what is being prepared, and how far the shelter is from the fire.
- **Proof and cost at `/results`.** The measured numbers behind each claim.

## Run it locally

You need Node.js 22.18 or later (built and tested on Node.js 26) and PostgreSQL 17 with the PostGIS 3.5 and `btree_gist` extensions, reachable by a superuser. [Postgres.app](https://postgresapp.com) ships all three.

By default everything looks for PostgreSQL at `postgres://postgres@127.0.0.1:5439`. If yours is elsewhere, set both variables first:

```sh
export DATABASE_URL=postgres://postgres@127.0.0.1:5432/baymuster_local
export ADMIN_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
```

Then:

```sh
npm ci
npm run db:migrate -- --fresh   # creates the baymuster_local database and applies migrations/
npm run preview                 # builds the site, then serves it with the local backend
```

Open <http://127.0.0.1:5173>. The backend listens on <http://127.0.0.1:3001>. Both bind to loopback only.

`npm run dev` does the same with the Vite dev server in place of the built site.

## Test

```sh
npm test
```

This runs the backend tests against throwaway databases named `baymuster_test_*`, builds the site, then runs the site tests. `npm run typecheck` checks types in both packages. [GitHub Actions](.github/workflows/ci.yml) runs the same checks on every push to `main` and every pull request, against the stock `postgis/postgis:17-3.5` image.

The backend tests cover the planner on the Sonoma fixture, ten dispatchers racing for the last bay, the access rules for every role, and the official Amplify client in token mode.

## Deploy to AWS Amplify Gen 3

The repository is laid out for Amplify Gen 3: [`amplify.jsonc`](amplify.jsonc) at the root names the build and the backend, and [`migrations/`](migrations) is the whole schema. The Basic plan is free.

```sh
aws amplifygen3 app list        # checks your credentials
npm run build                   # optional: catches build errors before uploading
aws amplifygen3 deploy          # uploads, builds, applies migrations/, deploys to preview
```

`deploy` prints a `Visit:` URL when it finishes. The build service runs `npm ci` and `npm run build` itself. Every deployment of an app with a backend carries `AMPLIFY_BACKEND_URL` and `AMPLIFY_BACKEND_PUBLISHABLE_KEY`, and the Vite build inlines both for the browser.

After the preview deploy checks out, `aws amplifygen3 deploy -e production` deploys the same source to production.

## Layout

| Path | What it holds |
|---|---|
| `migrations/` | Tables, access rules, the Sonoma fixture, the planner, dispatch and intake functions |
| `packages/web/` | The static site: React, TypeScript, Vite, MapLibre GL |
| `packages/local-backend/` | Local stand-in for the Amplify backend, and the backend tests |
| `amplify.jsonc` | Amplify Gen 3 app, routes and sign-in configuration |

## Data and attribution

- Households, needs, shelter capacities and statuses are synthetic drill data. Shelter names and locations are real public facilities.
- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, under the Open Database License. The bundled county outline and town locations come from OpenStreetMap.
- Map tiles by [OpenFreeMap](https://openfreemap.org), using the [OpenMapTiles](https://openmaptiles.org) schema. Drawn with [MapLibre GL JS](https://maplibre.org) (BSD-3-Clause).
- Fonts: Instrument Sans and IBM Plex Mono, both under the SIL Open Font License 1.1, served from the site itself.

## License

[MIT](LICENSE).
