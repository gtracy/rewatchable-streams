'use strict';

/**
 * Read-only diagnostic CLI: inspect one movie across DynamoDB
 * (podcast_movies + movie_streams), TMDB, and Movie of the Night
 * (Streaming Availability), flagging errors and cross-system discrepancies.
 *
 * Strictly read-only: only Get/Scan on DynamoDB and GET-style API lookups.
 * Never prints API keys or AWS credentials.
 */

const fs = require('fs');
const path = require('path');
const { parseArgs: parseNodeArgs } = require('util');

const envPath = path.resolve(__dirname, '../.env.json');
if (fs.existsSync(envPath)) {
  require('dotenv-json')({ path: envPath });
}

const config = require('../config');

const USAGE = `Usage: node bin/lookup-movie.js <tmdbId> [options]
       node bin/lookup-movie.js --tmdb <id> | --imdb <tt...> | --pod-guid <guid> [options]

Options:
  --tmdb <id>        TMDB movie id (positive integer)
  --imdb <tt...>     IMDb id (e.g. tt0113277)
  --pod-guid <guid>  podcast_movies partition key (pod_guid)
  --prod             Target live AWS DynamoDB (sets NODE_ENV=prod)
  --json             Machine-readable JSON output
  --skip-dynamo      Skip DynamoDB lookups
  --skip-apis        Skip TMDB and Streaming Availability lookups
  --help             Show this help

Exit codes: 0 = all checked systems agree, 2 = discrepancies or upstream
lookup errors, 1 = invalid arguments.`;

function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseNodeArgs({
      args: argv,
      allowPositionals: true,
      options: {
        tmdb: { type: 'string' },
        imdb: { type: 'string' },
        'pod-guid': { type: 'string' },
        prod: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'skip-dynamo': { type: 'boolean', default: false },
        'skip-apis': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new Error(error.message);
  }

  const { values, positionals } = parsed;
  if (values.help) {
    return { help: true };
  }
  if (positionals.length > 1) {
    throw new Error(`Expected at most one positional tmdbId, got ${positionals.length}`);
  }

  let tmdbRaw = values.tmdb;
  if (positionals.length === 1) {
    if (tmdbRaw !== undefined && tmdbRaw !== positionals[0]) {
      throw new Error('Positional tmdbId and --tmdb disagree');
    }
    tmdbRaw = positionals[0];
  }

  let tmdbId = null;
  if (tmdbRaw !== undefined) {
    if (!/^[1-9]\d*$/.test(tmdbRaw) || !Number.isSafeInteger(Number(tmdbRaw))) {
      throw new Error(`Invalid TMDB id: ${tmdbRaw} (expected a positive integer)`);
    }
    tmdbId = Number(tmdbRaw);
  }

  let imdbId = null;
  if (values.imdb !== undefined) {
    if (!/^tt\d+$/.test(values.imdb)) {
      throw new Error(`Invalid IMDb id: ${values.imdb} (expected tt followed by digits)`);
    }
    imdbId = values.imdb;
  }

  let podGuid = null;
  if (values['pod-guid'] !== undefined) {
    podGuid = values['pod-guid'].trim();
    if (!podGuid) {
      throw new Error('Invalid --pod-guid: expected a non-empty string');
    }
  }

  if (tmdbId === null && imdbId === null && podGuid === null) {
    throw new Error('Provide a tmdbId, --tmdb, --imdb, or --pod-guid');
  }
  if (values['skip-dynamo'] && values['skip-apis']) {
    throw new Error('--skip-dynamo and --skip-apis cannot be combined (nothing to check)');
  }

  return {
    help: false,
    tmdbId,
    imdbId,
    podGuid,
    prod: values.prod,
    json: values.json,
    skipDynamo: values['skip-dynamo'],
    skipApis: values['skip-apis'],
  };
}

function secretValues() {
  return [
    process.env.TMDB_API_KEY,
    process.env.MOVIE_OF_THE_NIGHT_API_KEY,
    process.env.AWS_SECRET_ACCESS_KEY,
    process.env.AWS_SESSION_TOKEN,
  ].filter((value) => typeof value === 'string' && value.length > 0);
}

/** Strip credentials / api_key params from any text before it is printed. */
function sanitize(text, extraSecrets = []) {
  let result = String(text ?? '');
  for (const secret of [...secretValues(), ...extraSecrets]) {
    if (secret) {
      result = result.split(secret).join('<redacted>');
    }
  }
  return result
    .replace(/([?&]api_key=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/(authorization\s*[:=]\s*)\S+/gi, '$1<redacted>');
}

function errorStatusCode(error) {
  return (
    error?.status ??
    error?.statusCode ??
    error?.response?.status ??
    error?.$metadata?.httpStatusCode ??
    null
  );
}

function sanitizeError(error) {
  const status = errorStatusCode(error);
  const message = sanitize(error?.message || error || 'unknown error').trim();
  const combined =
    status && !message.startsWith(`HTTP ${status}`) ? `HTTP ${status}: ${message}` : message;
  return combined.slice(0, 500);
}

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value === null || value === undefined ? undefined : value;
  }
  if (typeof headers === 'object') {
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lower && value !== undefined && value !== null) {
        return value;
      }
    }
  }
  return undefined;
}

function parseQuotaRemaining(headers) {
  const raw =
    getHeader(headers, 'x-ratelimit-requests-remaining') ??
    getHeader(headers, 'x-ratelimit-remaining');
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function createDocClient(options) {
  if (options.prod) {
    process.env.NODE_ENV = 'prod';
  }
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
  return DynamoDBDocumentClient.from(new DynamoDBClient(config.getAWSConfig()));
}

async function scanAll(docClient, ScanCommand, params) {
  const items = [];
  let lastEvaluatedKey;
  do {
    const result = await docClient.send(
      new ScanCommand({ ...params, ExclusiveStartKey: lastEvaluatedKey })
    );
    if (Array.isArray(result.Items)) {
      items.push(...result.Items);
    }
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);
  return items;
}

/**
 * Read-only DynamoDB lookup. Per-table failures are captured in `errors`
 * so data from the other table still displays.
 */
async function lookupDynamo(options, deps = {}) {
  const { GetCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
  const docClient = deps.docClient || createDocClient(options);
  const podcastTable =
    deps.podcastTable || process.env.DYNAMO_PODCAST_MOVIES_TABLE || 'podcast_movies';
  const streamsTable =
    deps.streamsTable ||
    process.env.DYNAMO_MOVIE_STREAMS_TABLE ||
    process.env.MOVIE_STREAMS_TABLE ||
    'movie_streams';

  const result = { podcastMovies: [], movieStream: null, errors: [] };

  // podcast_movies: Get by pod_guid, else filtered scan on tmdb_id / imdb_id.
  try {
    if (options.podGuid) {
      const got = await docClient.send(
        new GetCommand({ TableName: podcastTable, Key: { pod_guid: options.podGuid } })
      );
      result.podcastMovies = got.Item ? [got.Item] : [];
    } else {
      const field = options.tmdbId !== null && options.tmdbId !== undefined ? 'tmdb_id' : 'imdb_id';
      const value = field === 'tmdb_id' ? options.tmdbId : options.imdbId;
      result.podcastMovies = await scanAll(docClient, ScanCommand, {
        TableName: podcastTable,
        FilterExpression: `${field} = :value`,
        ExpressionAttributeValues: { ':value': value },
      });
    }
  } catch (error) {
    result.errors.push(`podcast_movies lookup failed: ${sanitizeError(error)}`);
  }

  // movie_streams: Get by tmdb_id (from the query, or resolved via the
  // podcast record), else filtered scan on imdb_id.
  const resolvedTmdbId =
    options.tmdbId ??
    (options.podGuid
      ? result.podcastMovies.find((item) => item.tmdb_id)?.tmdb_id ?? null
      : null);
  try {
    if (resolvedTmdbId !== null && resolvedTmdbId !== undefined) {
      const got = await docClient.send(
        new GetCommand({
          TableName: streamsTable,
          Key: { tmdb_id: Number(resolvedTmdbId) },
        })
      );
      result.movieStream = got.Item || null;
    } else if (options.imdbId) {
      const items = await scanAll(docClient, ScanCommand, {
        TableName: streamsTable,
        FilterExpression: 'imdb_id = :value',
        ExpressionAttributeValues: { ':value': options.imdbId },
      });
      result.movieStream = items[0] || null;
    }
  } catch (error) {
    result.errors.push(`movie_streams lookup failed: ${sanitizeError(error)}`);
  }

  return result;
}

async function lookupTmdb(options, deps = {}) {
  const apiKey = deps.apiKey ?? process.env.TMDB_API_KEY;
  if (!apiKey) {
    return { data: null, error: 'Missing TMDB_API_KEY', missingApiKey: true };
  }
  if (!options.tmdbId && !options.imdbId) {
    return { data: null, error: 'Cannot resolve a pod-guid to a TMDB movie without DynamoDB' };
  }
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const url = options.tmdbId
    ? `https://api.themoviedb.org/3/movie/${encodeURIComponent(options.tmdbId)}?api_key=${encodeURIComponent(apiKey)}`
    : `https://api.themoviedb.org/3/find/${encodeURIComponent(options.imdbId)}?external_source=imdb_id&api_key=${encodeURIComponent(apiKey)}`;

  let response;
  try {
    response = await fetchFn(url, { signal: AbortSignal.timeout(15000) });
  } catch (error) {
    return { data: null, error: sanitizeError(error), statusCode: errorStatusCode(error) };
  }

  if (!response.ok) {
    let detail = '';
    try {
      detail = sanitize(await response.text()).slice(0, 200);
    } catch {
      // Body unreadable; the status code alone is enough.
    }
    return {
      data: null,
      statusCode: response.status,
      error: `HTTP ${response.status} from TMDB${detail ? `: ${detail}` : ''}`,
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    return { data: null, statusCode: response.status, error: sanitizeError(error) };
  }

  if (!options.tmdbId) {
    const match = Array.isArray(payload.movie_results) ? payload.movie_results[0] : null;
    if (!match) {
      return {
        data: null,
        statusCode: response.status,
        error: `No TMDB movie found for IMDb id ${options.imdbId}`,
      };
    }
    return { data: match, statusCode: response.status };
  }
  return { data: payload, statusCode: response.status };
}

function defaultCreateStreamingClient(apiKey) {
  const streamingAvailability = require('streaming-availability');
  return new streamingAvailability.Client(
    new streamingAvailability.Configuration({ apiKey })
  );
}

async function lookupStreamingAvailability(options, deps = {}) {
  const apiKey = deps.apiKey ?? process.env.MOVIE_OF_THE_NIGHT_API_KEY;
  if (!apiKey && !deps.streamingClient && !deps.createStreamingClient) {
    return {
      data: null,
      error: 'Missing MOVIE_OF_THE_NIGHT_API_KEY',
      missingApiKey: true,
      quotaRemaining: null,
    };
  }
  if (!options.tmdbId && !options.imdbId) {
    return {
      data: null,
      error: 'Cannot resolve a pod-guid to a streaming lookup without DynamoDB',
      quotaRemaining: null,
    };
  }

  let responseHeaders = null;
  try {
    const client =
      deps.streamingClient ||
      (deps.createStreamingClient || defaultCreateStreamingClient)(apiKey);
    let showsApi = client.showsApi;
    if (showsApi && typeof showsApi.withPostMiddleware === 'function') {
      showsApi = showsApi.withPostMiddleware(async ({ response }) => {
        if (response && response.headers) {
          responseHeaders = response.headers;
        }
      });
    }
    const id = options.tmdbId ? `movie/${options.tmdbId}` : options.imdbId;
    const data = await showsApi.getShow({ id, country: 'us' });
    return { data: data || null, quotaRemaining: parseQuotaRemaining(responseHeaders) };
  } catch (error) {
    return {
      data: null,
      statusCode: errorStatusCode(error),
      error: sanitizeError(error),
      quotaRemaining:
        parseQuotaRemaining(error?.response?.headers) ?? parseQuotaRemaining(responseHeaders),
    };
  }
}

function normalizeTitle(title) {
  if (typeof title !== 'string') return null;
  const normalized = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^(the|a|an) /, '');
  return normalized || null;
}

function normalizeTmdbId(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(String(value).replace(/^movie\//, ''));
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function extractYear(value) {
  if (value === null || value === undefined) return null;
  const match = String(value).match(/\b(18|19|20|21)\d{2}\b/);
  return match ? Number(match[0]) : null;
}

/** Comparable identity fields per source, for cross-system mismatch checks. */
function sourceFields(report) {
  const sources = [];
  const { query, dynamo, tmdb, streaming } = report;
  if (query.tmdbId || query.imdbId) {
    sources.push({
      name: 'query',
      tmdb_id: normalizeTmdbId(query.tmdbId),
      imdb_id: query.imdbId || null,
      title: null,
      releaseYear: null,
    });
  }
  if (dynamo && !dynamo.skipped) {
    for (const item of dynamo.podcastMovies || []) {
      sources.push({
        name: 'podcast_movies',
        tmdb_id: normalizeTmdbId(item.tmdb_id),
        imdb_id: item.imdb_id || null,
        title: normalizeTitle(item.movie_title || item.title),
        releaseYear: extractYear(item.release_date ?? item.releaseYear),
      });
    }
    if (dynamo.movieStream) {
      const item = dynamo.movieStream;
      sources.push({
        name: 'movie_streams',
        tmdb_id: normalizeTmdbId(item.tmdb_id),
        imdb_id: item.imdb_id || null,
        title: normalizeTitle(item.title),
        releaseYear: extractYear(item.releaseYear ?? item.release_date),
      });
    }
  }
  if (tmdb?.data) {
    sources.push({
      name: 'tmdb',
      tmdb_id: normalizeTmdbId(tmdb.data.id),
      imdb_id: tmdb.data.imdb_id || null,
      title: normalizeTitle(tmdb.data.title || tmdb.data.original_title),
      releaseYear: extractYear(tmdb.data.release_date),
    });
  }
  if (streaming?.data) {
    sources.push({
      name: 'streaming_availability',
      tmdb_id: normalizeTmdbId(streaming.data.tmdbId),
      imdb_id: streaming.data.imdbId || null,
      title: normalizeTitle(streaming.data.title),
      releaseYear: extractYear(streaming.data.releaseYear),
    });
  }
  return sources;
}

function detectDiscrepancies(report) {
  const discrepancies = [];
  const { dynamo, tmdb, streaming } = report;

  if (dynamo && !dynamo.skipped) {
    for (const error of dynamo.errors || []) {
      discrepancies.push(sanitize(error));
    }
    if (!dynamo.podcastMovies || dynamo.podcastMovies.length === 0) {
      discrepancies.push('Missing record in podcast_movies');
    }
    if (!dynamo.movieStream) {
      discrepancies.push('Missing record in movie_streams');
    } else if (
      dynamo.movieStream.refresh_status &&
      dynamo.movieStream.refresh_status !== 'ok'
    ) {
      const detail = dynamo.movieStream.refresh_error
        ? `: ${sanitize(dynamo.movieStream.refresh_error)}`
        : '';
      discrepancies.push(
        `movie_streams refresh_status is '${dynamo.movieStream.refresh_status}'${detail}`
      );
    }
  }

  if (tmdb && !tmdb.skipped && tmdb.error) {
    discrepancies.push(`TMDB lookup failed: ${sanitize(tmdb.error)}`);
  }
  if (streaming && !streaming.skipped && streaming.error) {
    discrepancies.push(`Streaming Availability lookup failed: ${sanitize(streaming.error)}`);
  }

  const sources = sourceFields(report);
  for (const field of ['tmdb_id', 'imdb_id', 'title', 'releaseYear']) {
    const seen = new Map();
    for (const source of sources) {
      const value = source[field];
      if (value !== null && value !== undefined && !seen.has(String(value))) {
        seen.set(String(value), source.name);
      }
    }
    if (seen.size > 1) {
      const parts = [...seen.entries()].map(([value, name]) => `${name}=${value}`);
      discrepancies.push(`${field} mismatch across systems: ${parts.join(', ')}`);
    }
  }

  return discrepancies;
}

function summarizeRecord(record) {
  if (!record) return '  (none)';
  const lines = [];
  const fields = [
    'pod_guid',
    'pod_title',
    'pod_date',
    'tmdb_id',
    'tmdbId',
    'id',
    'imdb_id',
    'imdbId',
    'movie_title',
    'title',
    'release_date',
    'releaseYear',
    'refresh_status',
    'refresh_error',
    'last_updated',
  ];
  for (const field of fields) {
    if (record[field] !== undefined && record[field] !== null) {
      lines.push(`  ${field}: ${sanitize(record[field])}`);
    }
  }
  const options = record.streamingOptions;
  if (Array.isArray(options)) {
    lines.push(`  streamingOptions: ${options.length} US option(s)`);
  } else if (options && Array.isArray(options.us)) {
    lines.push(`  streamingOptions.us: ${options.us.length} option(s)`);
  }
  return lines.length > 0 ? lines.join('\n') : '  (record present, no summary fields)';
}

function formatReport(report) {
  const { query, dynamo, tmdb, streaming, discrepancies } = report;
  const lines = [];
  const queryParts = [
    query.tmdbId ? `tmdb=${query.tmdbId}` : null,
    query.imdbId ? `imdb=${query.imdbId}` : null,
    query.podGuid ? `pod-guid=${query.podGuid}` : null,
    query.prod ? 'prod' : null,
  ].filter(Boolean);
  lines.push(`Movie lookup (${queryParts.join(', ')})`);
  lines.push('');

  lines.push('DynamoDB podcast_movies:');
  if (dynamo.skipped) {
    lines.push('  (skipped)');
  } else if (!dynamo.podcastMovies || dynamo.podcastMovies.length === 0) {
    lines.push('  (no record)');
  } else {
    dynamo.podcastMovies.forEach((item, index) => {
      if (dynamo.podcastMovies.length > 1) lines.push(`  [${index + 1}]`);
      lines.push(summarizeRecord(item));
    });
  }
  lines.push('');
  lines.push('DynamoDB movie_streams:');
  lines.push(dynamo.skipped ? '  (skipped)' : summarizeRecord(dynamo.movieStream));
  for (const error of dynamo.errors || []) {
    lines.push(`  error: ${sanitize(error)}`);
  }
  lines.push('');

  lines.push('TMDB:');
  if (tmdb.skipped) lines.push('  (skipped)');
  else if (tmdb.error) lines.push(`  error: ${sanitize(tmdb.error)}`);
  else lines.push(summarizeRecord(tmdb.data));
  lines.push('');

  lines.push('Streaming Availability (Movie of the Night):');
  if (streaming.skipped) lines.push('  (skipped)');
  else if (streaming.error) lines.push(`  error: ${sanitize(streaming.error)}`);
  else lines.push(summarizeRecord(streaming.data));
  if (streaming.quotaRemaining !== null && streaming.quotaRemaining !== undefined) {
    lines.push(`  quotaRemaining: ${streaming.quotaRemaining}`);
  }
  lines.push('');

  if (discrepancies.length === 0) {
    lines.push('Discrepancies: none');
  } else {
    lines.push('Discrepancies:');
    for (const discrepancy of discrepancies) {
      lines.push(`  - ${sanitize(discrepancy)}`);
    }
  }
  return sanitize(lines.join('\n'));
}

async function runLookup(options, deps = {}) {
  if (options.help) {
    return { exitCode: 0, output: USAGE, report: null };
  }

  const query = {
    tmdbId: options.tmdbId ?? null,
    imdbId: options.imdbId ?? null,
    podGuid: options.podGuid ?? null,
    prod: Boolean(options.prod),
  };

  let dynamo = { skipped: true, podcastMovies: [], movieStream: null, errors: [] };
  let apiOptions = { ...options };

  // A pod-guid alone can only be resolved to tmdb/imdb ids via DynamoDB,
  // so that lookup goes first; otherwise all systems run concurrently.
  const needsDynamoFirst =
    !options.skipDynamo && !options.skipApis && !options.tmdbId && !options.imdbId;

  if (needsDynamoFirst) {
    dynamo = await lookupDynamo(options, deps);
    const resolved = dynamo.podcastMovies[0];
    if (resolved) {
      apiOptions = {
        ...options,
        tmdbId: normalizeTmdbId(resolved.tmdb_id),
        imdbId: resolved.imdb_id || null,
      };
    }
  }

  const tasks = {};
  if (!options.skipDynamo && !needsDynamoFirst) {
    tasks.dynamo = lookupDynamo(options, deps);
  }
  if (!options.skipApis) {
    tasks.tmdb = lookupTmdb(apiOptions, deps.tmdbDeps || deps);
    tasks.streaming = lookupStreamingAvailability(apiOptions, deps.streamingDeps || deps);
  }

  const keys = Object.keys(tasks);
  const settled = await Promise.allSettled(keys.map((key) => tasks[key]));
  const results = {};
  settled.forEach((outcome, index) => {
    results[keys[index]] =
      outcome.status === 'fulfilled'
        ? outcome.value
        : { data: null, error: sanitizeError(outcome.reason), errors: [sanitizeError(outcome.reason)] };
  });

  if (results.dynamo) {
    dynamo = results.dynamo.podcastMovies
      ? results.dynamo
      : { podcastMovies: [], movieStream: null, errors: results.dynamo.errors || [] };
  }
  const tmdb = options.skipApis ? { skipped: true, data: null } : results.tmdb;
  const streaming = options.skipApis
    ? { skipped: true, data: null, quotaRemaining: null }
    : results.streaming;

  const report = { query, dynamo, tmdb, streaming, discrepancies: [] };
  report.discrepancies = detectDiscrepancies(report);

  const output = options.json
    ? sanitize(JSON.stringify(report, null, 2))
    : formatReport(report);
  return { exitCode: report.discrepancies.length === 0 ? 0 : 2, output, report };
}

if (require.main === module) {
  (async () => {
    let options;
    try {
      options = parseArgs(process.argv.slice(2));
    } catch (error) {
      console.error(`Error: ${error.message}\n\n${USAGE}`);
      process.exitCode = 1;
      return;
    }
    const { exitCode, output } = await runLookup(options);
    console.log(output);
    process.exitCode = exitCode;
  })().catch((error) => {
    console.error(sanitizeError(error));
    process.exitCode = 2;
  });
}

module.exports = {
  USAGE,
  parseArgs,
  sanitize,
  sanitizeError,
  lookupDynamo,
  lookupTmdb,
  lookupStreamingAvailability,
  detectDiscrepancies,
  formatReport,
  runLookup,
};
