# Rewatchable Streams
Maps episodes of [The Rewatchables](https://www.theringer.com/the-rewatchables)
podcast to the streaming services where each movie can be watched, and publishes
the result as a searchable React web app.

[![Test](https://github.com/gtracy/rewatchable-streams/actions/workflows/test.yml/badge.svg)](https://github.com/gtracy/rewatchable-streams/actions/workflows/test.yml)
[![Deploy](https://github.com/gtracy/rewatchable-streams/actions/workflows/deploy.yml/badge.svg)](https://github.com/gtracy/rewatchable-streams/actions/workflows/deploy.yml)

The pipeline polls the show's RSS feed, resolves each episode's movie via TMDB,
fetches US streaming availability via the Movie of the Night (Streaming
Availability) API, and rebuilds a static JSON catalog that the web app loads
through a signed S3 URL.

## Architecture & Data Flow

```mermaid
flowchart LR
    RSS[Megaphone RSS feed<br/>feeds.megaphone.fm/the-rewatchables] --> RP[packages/rss_polling<br/>scheduled Lambda]
    RP --> PM[(DynamoDB<br/>podcast_movies)]
    PM -- DynamoDB Stream --> SF[packages/streams_fetch<br/>Lambda]
    SF --> MOTN[Movie of the Night API<br/>Streaming Availability]
    MOTN --> MS[(DynamoDB<br/>movie_streams)]
    MS -- last_updated-index GSI --> SR[packages/streams_refresh<br/>daily EventBridge Lambda]
    SR --> MOTN
    SF -. async invoke .-> WJ[packages/www_job<br/>daily EventBridge Lambda]
    PM --> WJ
    MS --> WJ
    WJ --> S3[(S3: rewatchables<br/>data_files/podcast_movie_data.json)]
    LP[packages/landing-page<br/>React SPA on S3] --> FU[packages/fetch_url<br/>API Gateway Lambda]
    FU --> S3
    S3 -. presigned URL .-> LP
```

1. **Ingest** — `rss_polling` polls the Megaphone RSS feed on a schedule, looks
   up each new episode's movie in TMDB, and writes it to `podcast_movies`.
2. **Enrich** — `streams_fetch` is triggered by the `podcast_movies` DynamoDB
   Stream, fetches streaming availability from the Movie of the Night API
   (via shared logic in `utils/streams.js`), writes it to `movie_streams`, and
   asynchronously triggers `www_job` so new episodes publish immediately.
3. **Refresh** — `streams_refresh` runs daily via EventBridge (`cron(15 9 * * ? *)`)
   and re-fetches streaming details for the 25 oldest entries in `movie_streams`
   (queried via the `last_updated-index` GSI) with 500ms pacing, 429 backoff,
   failure queue advancement, and a 25-request quota reserve so availability
   stays current within Movie of the Night's 1,000 requests/month Free Plan cap.
4. **Publish** — `www_job` runs daily via EventBridge (`cron(25 9 * * ? *)`,
   10 minutes after `streams_refresh`) as well as after new episode inserts from
   `streams_fetch`, joins `podcast_movies` and `movie_streams`, uploads the merged
   catalog (`data_files/podcast_movie_data.json`), static movie/streaming pages,
   and SEO artifacts to `s3://rewatchables`, and invalidates CloudFront.
5. **Serve** — the `landing-page` React SPA (hosted on S3) calls the `fetch_url`
   Lambda through API Gateway, which returns a temporary presigned S3 URL
   (1 hour by default) for the catalog JSON. The bucket itself stays private.

## Repository Structure

| Path | Role |
| --- | --- |
| `packages/rss_polling` | Scheduled Lambda: polls the podcast RSS feed, resolves movies via TMDB, writes to `podcast_movies`. |
| `packages/streams_fetch` | Lambda triggered by the `podcast_movies` DynamoDB Stream: fetches streaming availability, writes to `movie_streams`, and triggers `www_job`. |
| `packages/streams_refresh` | Scheduled Lambda (daily EventBridge, `09:15 UTC`): re-fetches streaming details for the stalest `movie_streams` entries. |
| `packages/www_job` | Scheduled Lambda (daily EventBridge, `09:25 UTC`, plus async invoke from `streams_fetch`): joins both tables into `podcast_movie_data.json`, static HTML pages, and SEO artifacts in S3. |
| `packages/fetch_url` | API Gateway Lambda: issues a presigned S3 URL for the catalog JSON. |
| `packages/landing-page` | React (Vite/MUI) web app served from S3 + CloudFront. |
| `infra/` | AWS CDK (TypeScript) stack managing DynamoDB, S3, CloudFront, API Gateway, Lambdas, and EventBridge. |
| `utils/` | Shared code, including `streams.js` (Movie of the Night fetch logic). |
| `bin/` | `initDynamo.js` (create the DynamoDB tables), `backfill-streams.js` (backfill `movie_streams` from `podcast_movies`), `lookup-movie.js` (read-only per-movie diagnostic across DynamoDB, TMDB, and Streaming Availability). |
| `config.js` | Root config: environment, log level, and AWS/DynamoDB Local settings. |
| `samples/` | Example DynamoDB items, TMDB responses, and streaming entries. |
| `scripts/` | `smoke-signed-url.mjs` — smoke-test for the signed-URL flow. |

## Data Model & External APIs

DynamoDB tables are created by `node bin/initDynamo.js` (5 read/write capacity
units each):

- **`podcast_movies`** — partition key `pod_guid` (String). One item per podcast
  episode, with the resolved TMDB movie id.
- **`movie_streams`** — partition key `tmdb_id` (Number), with a global
  secondary index **`last_updated-index`** (`gsi_pk` hash, `last_updated`
  range) used by `streams_refresh` to find the stalest entries.

External dependencies:

- **Megaphone RSS feed** — `https://feeds.megaphone.fm/the-rewatchables`
- **TMDB API** — movie lookup by title
- **Movie of the Night (Streaming Availability) API** — US streaming availability
- **AWS** — DynamoDB, Lambda, EventBridge (schedules), API Gateway, S3

## Local Development Setup

### Prerequisites

- Node.js 24+ and npm
- Docker (for DynamoDB Local)
- AWS CLI (for deployment)

Install dependencies across all 8 subpackages from the repo root:

```bash
npm run install:all   # alias: npm run setup
```

### Configuration

Create a root `.env.json` (loaded via `dotenv-json`; gitignored — never commit
real keys):

```json
{
  "TMDB_API_KEY": "<your-tmdb-key>",
  "MOVIE_OF_THE_NIGHT_API_KEY": "<your-motn-key>",
  "DYNAMO_PODCAST_MOVIES_TABLE": "podcast_movies",
  "DYNAMO_MOVIE_STREAMS_TABLE": "movie_streams"
}
```

| Variable | Used by |
| --- | --- |
| `TMDB_API_KEY` | `rss_polling` (TMDB lookups) |
| `MOVIE_OF_THE_NIGHT_API_KEY` | `utils/streams.js` (streaming availability) |
| `DYNAMO_PODCAST_MOVIES_TABLE` | `rss_polling`, `streams_fetch`, `streams_refresh`, `bin/` |
| `DYNAMO_MOVIE_STREAMS_TABLE` | `streams_fetch`, `streams_refresh`, `bin/` |
| `BUILD_JSON_FUNCTION_NAME` | `streams_fetch` — Lambda name invoked asynchronously after new episode inserts (`rewatchables-build-JSON` in prod; unset locally) |
| `STREAM_REFRESH_LIMIT` | `streams_refresh` — batch size per run (default `5` locally, `25` in prod CDK, max `50`) |
| `STREAM_REFRESH_PACING_MS` | `streams_refresh` — delay between API calls in ms (default `500`, max `10000`) |
| `STREAM_REFRESH_QUOTA_RESERVE` | `streams_refresh` — stops batch early if remaining monthly API quota drops to/below this reserve (default `25`) |
| `PODCAST_MOVIES_TABLE`, `MOVIE_STREAMS_TABLE` | `www_job` (defaults `podcast_movies` / `movie_streams`) |
| `S3_BUCKET`, `S3_KEY` | `www_job`, `fetch_url` (defaults `rewatchables` / `data_files/podcast_movie_data.json`) |
| `URL_EXPIRY_SECONDS` | `fetch_url` (default `3600`) |
| `LOCAL_OUTPUT_PATH` | `www_job` — writes merged catalog JSON to disk and skips S3 upload |
| `VITE_DATA_URL` | `landing-page` — fetches catalog JSON directly from a local URL (e.g. `/local-data.json`) instead of prod API Gateway + S3 |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | AWS SDK v3 (required even for DynamoDB Local; any dummy values work locally) |
| `LOG_LEVEL`, `NODE_ENV` | `config.js` (`NODE_ENV=prod` uses real AWS; otherwise uses `http://localhost:8000`) |

### Bootstrapping a Local Environment

1. **Start DynamoDB Local** (use `-sharedDb` so all scripts and `dynamodb-admin` share one database):

   ```bash
   docker run -p 8000:8000 amazon/dynamodb-local -jar DynamoDBLocal.jar -inMemory -sharedDb
   ```

2. **Export local AWS env vars** in your terminal session:

   ```bash
   export AWS_REGION=us-east-2
   export AWS_ACCESS_KEY_ID=local
   export AWS_SECRET_ACCESS_KEY=local
   ```

3. **Create the local tables and open `dynamodb-admin`** (`http://localhost:8001`):

   ```bash
   node bin/initDynamo.js

   DYNAMO_ENDPOINT=http://localhost:8000 \
   AWS_REGION=us-east-2 \
   AWS_ACCESS_KEY_ID=local \
   AWS_SECRET_ACCESS_KEY=local \
   npx dynamodb-admin
   ```

   > If DynamoDB Local was started without `-sharedDb`, `dynamodb-admin` must use
   > the exact same `AWS_REGION` and `AWS_ACCESS_KEY_ID` as `initDynamo.js` or it
   > will show 0 tables.

4. **Populate data and build the local catalog JSON** (completely offline from AWS prod):

   ```bash
   # Poll the RSS feed -> populates podcast_movies
   node packages/rss_polling/app-local.js

   # Populate movie_streams (backfill all, or test a single sample event)
   node bin/backfill-streams.js
   # or: node packages/streams_fetch/app-local.js

   # Join tables into local JSON for the web client (skips S3 upload)
   LOCAL_OUTPUT_PATH=packages/landing-page/public/local-data.json \
   node packages/www_job/app-local.js
   ```

5. **Run the web client** (`http://localhost:5173`):

   ```bash
   # Against local DynamoDB data:
   cd packages/landing-page && VITE_DATA_URL=/local-data.json npm start

   # Or omit VITE_DATA_URL to load live production data from API Gateway + S3:
   cd packages/landing-page && npm start
   ```

   *(All Node.js packages log structured JSON via `pino`. Pipe any command through `| npx pino-pretty` for human-readable terminal output.)*

## Debugging a Movie

`bin/lookup-movie.js` is a strictly read-only diagnostic that shows one
movie's state side by side across DynamoDB (`podcast_movies` +
`movie_streams`), TMDB, and Movie of the Night (Streaming Availability),
flagging missing records, failed refreshes, upstream API errors, and
cross-system mismatches (`tmdb_id`, `imdb_id`, title, release year). It never
prints API keys. Exit codes: `0` = all checked systems agree, `2` =
discrepancies or upstream errors, `1` = invalid arguments.

```bash
npm run debug:movie -- 575265 --prod      # live DynamoDB + APIs
node bin/lookup-movie.js --imdb tt0113277  # resolve from an IMDb id
node bin/lookup-movie.js --pod-guid <guid> --json
node bin/lookup-movie.js 949 --skip-apis   # DynamoDB only (local by default)
node bin/lookup-movie.js --help
```

## Testing

Run the entire test suite from the repo root (shared fixtures, all 7 backend
packages, and the React frontend):

```bash
npm test
```

Targeted scripts:

- `npm run test:fixtures` — validates `test/fixtures.js` and `samples/` JSON schemas (`node --test`).
- `npm run test:backend` — runs Vitest across `packages/fetch_url`, `packages/rss_polling`, `packages/streams_fetch`, `packages/streams_refresh`, `packages/www_job`, `bin/`, and `utils/`.
- `npm run test:frontend` — runs Vitest + React Testing Library in `packages/landing-page`.
- `npm run test:infra` — runs Vitest CDK template assertions in `infra/`.
- `npm run build:frontend` — runs the Vite production build check in `packages/landing-page`.
- `npm run cdk:synth` / `npm run cdk:diff` / `npm run cdk:deploy` — synthesizes, diffs, or deploys `RewatchableStreamsStack` via AWS CDK.

GitHub Actions ([`.github/workflows/test.yml`](.github/workflows/test.yml)) runs
`test:fixtures`, `test:backend`, `test:frontend`, `test:infra`, `cdk synth`, and
`build:frontend` on every push to `main` and pull request.

## Deployment

All AWS infrastructure, Lambda functions, and frontend deployments are managed
by AWS CDK (`infra/`) and automated via GitHub Actions
([`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)) using GitHub
OIDC (`GitHubActions-CDK-RewatchableStreams`):

- **Release:** Publishing a GitHub release runs the full verify suite
  (fixtures, backend, frontend, CDK tests & synth, frontend build) **and**
  CodeQL (`javascript-typescript`, via
  [`.github/workflows/codeql.yml`](.github/workflows/codeql.yml)) in parallel;
  the deploy job only runs if both pass. It then deploys
  `RewatchableStreamsStack` via `cdk deploy`, syncs `packages/landing-page/build/`
  to `s3://rewatchables/webapp/` (preserving `www_job` SEO artifacts), invokes
  `rewatchables-build-JSON` to enrich `index.html` and invalidate CloudFront,
  and runs post-deploy smoke checks. Pushes to `main` do **not** deploy.
- **Manual (GitHub):** Trigger **Actions → Deploy → Run workflow** (`workflow_dispatch`).
- **Manual (Local CLI):** Run `npm run cdk:diff` or `npm run cdk:deploy` from the
  repo root (requires `TMDB_API_KEY` and `MOVIE_OF_THE_NIGHT_API_KEY` in SSM
  Parameter Store under `/rewatchables/prod/`).

CodeQL also runs standalone on pushes and pull requests to `main` and weekly
(Mondays 06:23 UTC).

### `main` branch protection (repo-admin checklist)

These are GitHub Settings / Ruleset options for the repo admin — they cannot
be set from a PR and must be applied manually in **Settings → Rules →
Rulesets** (or **Settings → Branches**):

- [ ] Block force pushes to `main` (`allow_force_pushes: false`)
- [ ] Require a pull request before merging to `main`
- [ ] Require status checks to pass before merging: `Shared Fixtures`,
  `Backend Tests`, `Frontend Tests & Build`, `CDK Infrastructure Tests & Synth`,
  and CodeQL (`CodeQL Analysis`)
