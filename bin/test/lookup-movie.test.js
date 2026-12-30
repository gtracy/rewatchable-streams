import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'module';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, ScanCommand, GetCommand } from '@aws-sdk/lib-dynamodb';

const require = createRequire(import.meta.url);

process.env.TMDB_API_KEY = 'tmdb-secret-key';
process.env.MOVIE_OF_THE_NIGHT_API_KEY = 'motn-secret-key';
process.env.DYNAMO_PODCAST_MOVIES_TABLE = 'test-podcast-movies';
process.env.DYNAMO_MOVIE_STREAMS_TABLE = 'test-movie-streams';

const ddbMock = mockClient(DynamoDBDocumentClient);
const lookup = require('../lookup-movie');

const podcastItem = {
  pod_guid: 'guid-1',
  pod_title: 'Heat episode',
  tmdb_id: 949,
  imdb_id: 'tt0113277',
  movie_title: 'Heat',
  release_date: '1995-12-15',
};
const streamItem = {
  tmdb_id: 949,
  imdb_id: 'tt0113277',
  title: 'Heat',
  releaseYear: 1995,
  refresh_status: 'ok',
  streamingOptions: [{ service: { id: 'netflix' }, type: 'subscription' }],
};
const tmdbData = {
  id: 949,
  imdb_id: 'tt0113277',
  title: 'Heat',
  release_date: '1995-12-15',
};
const streamingData = {
  id: 'movie/949',
  tmdbId: 'movie/949',
  imdbId: 'tt0113277',
  title: 'Heat',
  releaseYear: 1995,
  streamingOptions: { us: [] },
};

function mockDynamoHealthy() {
  ddbMock
    .on(ScanCommand, { TableName: 'test-podcast-movies' })
    .resolves({ Items: [podcastItem] });
  ddbMock
    .on(GetCommand, { TableName: 'test-movie-streams', Key: { tmdb_id: 949 } })
    .resolves({ Item: streamItem });
}

function healthyDeps(overrides = {}) {
  return {
    fetchFn: vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => tmdbData,
      text: async () => '',
    })),
    streamingClient: {
      showsApi: { getShow: vi.fn(async () => streamingData) },
    },
    ...overrides,
  };
}

describe('bin/lookup-movie.js parseArgs', () => {
  it('parses positional, flags, and switches', () => {
    expect(lookup.parseArgs(['575265', '--prod', '--json'])).toMatchObject({
      tmdbId: 575265,
      prod: true,
      json: true,
      skipDynamo: false,
      skipApis: false,
    });
    expect(lookup.parseArgs(['--imdb', 'tt0113277', '--skip-dynamo'])).toMatchObject({
      imdbId: 'tt0113277',
      skipDynamo: true,
    });
    expect(lookup.parseArgs(['--pod-guid', 'guid-1', '--skip-apis'])).toMatchObject({
      podGuid: 'guid-1',
      skipApis: true,
    });
    expect(lookup.parseArgs(['--help'])).toEqual({ help: true });
  });

  it('rejects invalid ids and argument combinations', () => {
    expect(() => lookup.parseArgs([])).toThrow(/Provide a tmdbId/);
    expect(() => lookup.parseArgs(['0'])).toThrow(/Invalid TMDB id/);
    expect(() => lookup.parseArgs(['-5'])).toThrow();
    expect(() => lookup.parseArgs(['abc'])).toThrow(/Invalid TMDB id/);
    expect(() => lookup.parseArgs(['--imdb', 'nm123'])).toThrow(/Invalid IMDb id/);
    expect(() => lookup.parseArgs(['--pod-guid', '  '])).toThrow(/pod-guid/);
    expect(() => lookup.parseArgs(['1', '2'])).toThrow(/at most one/);
    expect(() => lookup.parseArgs(['1', '--tmdb', '2'])).toThrow(/disagree/);
    expect(() => lookup.parseArgs(['1', '--skip-dynamo', '--skip-apis'])).toThrow(
      /cannot be combined/
    );
    expect(() => lookup.parseArgs(['1', '--nope'])).toThrow();
  });
});

describe('bin/lookup-movie.js runLookup', () => {
  beforeEach(() => {
    ddbMock.reset();
    process.env.TMDB_API_KEY = 'tmdb-secret-key';
    process.env.MOVIE_OF_THE_NIGHT_API_KEY = 'motn-secret-key';
  });

  it('healthy end-to-end lookup exits 0 with no discrepancies', async () => {
    mockDynamoHealthy();
    const deps = healthyDeps();
    const { exitCode, output, report } = await lookup.runLookup(
      lookup.parseArgs(['949']),
      deps
    );
    expect(exitCode).toBe(0);
    expect(report.discrepancies).toEqual([]);
    expect(output).toContain('Discrepancies: none');
    expect(output).not.toContain('tmdb-secret-key');
    expect(output).not.toContain('motn-secret-key');
    // TMDB fetched with a 15s timeout signal; streaming queried by movie/<id>.
    expect(deps.fetchFn.mock.calls[0][0]).toContain('/3/movie/949');
    expect(deps.fetchFn.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(deps.streamingClient.showsApi.getShow).toHaveBeenCalledWith({
      id: 'movie/949',
      country: 'us',
    });
  });

  it('upstream 502 still reports DynamoDB + TMDB and exits 2', async () => {
    mockDynamoHealthy();
    const deps = healthyDeps({
      streamingClient: {
        showsApi: {
          getShow: vi.fn(async () => {
            const error = new Error('Error fetching streaming details');
            error.status = 502;
            throw error;
          }),
        },
      },
    });
    const { exitCode, output, report } = await lookup.runLookup(
      lookup.parseArgs(['949']),
      deps
    );
    expect(exitCode).toBe(2);
    expect(report.dynamo.movieStream.title).toBe('Heat');
    expect(report.tmdb.data.title).toBe('Heat');
    expect(report.discrepancies.join(' ')).toMatch(/Streaming Availability.*502/);
    expect(output).toContain('podcast_movies');
  });

  it('flags missing records, refresh failure, and field mismatches', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [] });
    ddbMock.on(GetCommand).resolves({
      Item: {
        ...streamItem,
        imdb_id: 'tt9999999',
        title: 'Different Title',
        releaseYear: 2001,
        refresh_status: 'failed',
        refresh_error: 'HTTP 502 upstream',
      },
    });
    const { exitCode, report } = await lookup.runLookup(
      lookup.parseArgs(['949']),
      healthyDeps()
    );
    expect(exitCode).toBe(2);
    const text = report.discrepancies.join('\n');
    expect(text).toMatch(/Missing record in podcast_movies/);
    expect(text).toMatch(/refresh_status is 'failed'.*502/);
    expect(text).toMatch(/imdb_id mismatch/);
    expect(text).toMatch(/title mismatch/);
    expect(text).toMatch(/releaseYear mismatch/);
  });

  it('flags missing movie_streams and missing API keys', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [podcastItem] });
    ddbMock.on(GetCommand).resolves({});
    delete process.env.TMDB_API_KEY;
    delete process.env.MOVIE_OF_THE_NIGHT_API_KEY;
    const { exitCode, report } = await lookup.runLookup(lookup.parseArgs(['949']), {});
    expect(exitCode).toBe(2);
    const text = report.discrepancies.join('\n');
    expect(text).toMatch(/Missing record in movie_streams/);
    expect(text).toMatch(/Missing TMDB_API_KEY/);
    expect(text).toMatch(/Missing MOVIE_OF_THE_NIGHT_API_KEY/);
  });

  it('resolves --pod-guid through DynamoDB before API lookups', async () => {
    ddbMock
      .on(GetCommand, { TableName: 'test-podcast-movies', Key: { pod_guid: 'guid-1' } })
      .resolves({ Item: podcastItem });
    ddbMock
      .on(GetCommand, { TableName: 'test-movie-streams', Key: { tmdb_id: 949 } })
      .resolves({ Item: streamItem });
    const deps = healthyDeps();
    const { exitCode } = await lookup.runLookup(
      lookup.parseArgs(['--pod-guid', 'guid-1']),
      deps
    );
    expect(exitCode).toBe(0);
    expect(deps.fetchFn.mock.calls[0][0]).toContain('/3/movie/949');
  });

  it('looks up by --imdb via TMDB find and filtered scans', async () => {
    ddbMock
      .on(ScanCommand, {
        TableName: 'test-podcast-movies',
        FilterExpression: 'imdb_id = :value',
        ExpressionAttributeValues: { ':value': 'tt0113277' },
      })
      .resolves({ Items: [podcastItem] });
    ddbMock
      .on(ScanCommand, {
        TableName: 'test-movie-streams',
        FilterExpression: 'imdb_id = :value',
        ExpressionAttributeValues: { ':value': 'tt0113277' },
      })
      .resolves({ Items: [streamItem] });
    const deps = healthyDeps({
      fetchFn: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ movie_results: [tmdbData] }),
        text: async () => '',
      })),
    });
    const { exitCode } = await lookup.runLookup(
      lookup.parseArgs(['--imdb', 'tt0113277']),
      deps
    );
    expect(exitCode).toBe(0);
    expect(deps.fetchFn.mock.calls[0][0]).toContain('/3/find/tt0113277');
    expect(deps.streamingClient.showsApi.getShow).toHaveBeenCalledWith({
      id: 'tt0113277',
      country: 'us',
    });
  });

  it('redacts secrets from JSON output even on failed requests', async () => {
    mockDynamoHealthy();
    const deps = healthyDeps({
      fetchFn: vi.fn(async () => ({
        ok: false,
        status: 401,
        json: async () => ({}),
        text: async () =>
          'bad key tmdb-secret-key at https://api.themoviedb.org/3/movie/949?api_key=tmdb-secret-key',
      })),
      streamingClient: {
        showsApi: {
          getShow: vi.fn(async () => {
            throw new Error('auth failed for motn-secret-key');
          }),
        },
      },
    });
    const { exitCode, output } = await lookup.runLookup(
      lookup.parseArgs(['949', '--json']),
      deps
    );
    expect(exitCode).toBe(2);
    expect(output).not.toContain('tmdb-secret-key');
    expect(output).not.toContain('motn-secret-key');
    expect(output).toContain('<redacted>');
    expect(() => JSON.parse(output)).not.toThrow();
  });

  it('captures remaining quota headers from Streaming Availability', async () => {
    const client = {
      showsApi: {
        withPostMiddleware: (middleware) => ({
          getShow: async () => {
            await middleware({
              response: {
                headers: new Headers({ 'x-ratelimit-requests-remaining': '742' }),
              },
            });
            return streamingData;
          },
        }),
      },
    };
    const result = await lookup.lookupStreamingAvailability(
      { tmdbId: 949 },
      { streamingClient: client }
    );
    expect(result.quotaRemaining).toBe(742);
  });
});
