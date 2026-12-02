import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

const require = createRequire(import.meta.url);

// Stub utils/streams before loading app.js.
const mockFetchStream = vi.fn();
const mockIsRateLimitError = vi.fn((err) => err?.status === 429);
const utilsStreamsPath = require.resolve('../../../utils/streams');
require.cache[utilsStreamsPath] = {
  id: utilsStreamsPath,
  filename: utilsStreamsPath,
  loaded: true,
  exports: {
    fetchStream: mockFetchStream,
    isRateLimitError: mockIsRateLimitError,
  },
};

process.env.LOG_LEVEL = 'silent';

const app = require('../app');
const appLambda = require('../app-lambda');

const ddbMock = mockClient(DynamoDBDocumentClient);

describe('packages/streams_refresh/app.js getOldestMovieStreams', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    ddbMock.reset();
    process.env.DYNAMO_MOVIE_STREAMS_TABLE = 'test-movie-streams';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('queries DynamoDB using last_updated-index sorted oldest first', async () => {
    const items = [
      { tmdb_id: 11, title: 'Star Wars', last_updated: '2025-01-01T00:00:00.000Z' },
      { tmdb_id: 115, title: 'The Big Lebowski', last_updated: '2025-01-02T00:00:00.000Z' },
    ];
    ddbMock.on(QueryCommand).resolves({ Items: items });

    const result = await app.getOldestMovieStreams(10);

    expect(result).toEqual(items);
    const queryCalls = ddbMock.commandCalls(QueryCommand);
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].args[0].input).toEqual({
      TableName: 'test-movie-streams',
      IndexName: 'last_updated-index',
      KeyConditionExpression: '#gsi_pk = :pk_val',
      ExpressionAttributeNames: { '#gsi_pk': 'gsi_pk' },
      ExpressionAttributeValues: { ':pk_val': 'ALL_MOVIES' },
      ScanIndexForward: true,
      Limit: 10,
      ProjectionExpression: 'tmdb_id, title, last_updated',
    });
  });

  it('falls back to MOVIE_STREAMS_TABLE when DYNAMO_MOVIE_STREAMS_TABLE is unset', async () => {
    delete process.env.DYNAMO_MOVIE_STREAMS_TABLE;
    process.env.MOVIE_STREAMS_TABLE = 'fallback-movie-streams';
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await app.getOldestMovieStreams(5);

    expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input.TableName).toBe(
      'fallback-movie-streams'
    );
  });

  it('returns an empty array when DynamoDB returns no Items field', async () => {
    ddbMock.on(QueryCommand).resolves({});

    const result = await app.getOldestMovieStreams(5);

    expect(result).toEqual([]);
  });

  it('rethrows DynamoDB query errors', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('Index not found'));

    await expect(app.getOldestMovieStreams(5)).rejects.toThrow('Index not found');
  });
});

describe('packages/streams_refresh/app.js handler', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    ddbMock.reset();
    mockFetchStream.mockReset();
    mockFetchStream.mockResolvedValue({ ok: true, rateLimited: false, quotaRemaining: 500 });
    process.env.DYNAMO_MOVIE_STREAMS_TABLE = 'test-movie-streams';
    process.env.STREAM_REFRESH_PACING_MS = '0';
    delete process.env.STREAM_REFRESH_LIMIT;
    delete process.env.STREAM_REFRESH_QUOTA_RESERVE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('refreshes oldest movies using default limit of 5 and returns execution metrics', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { tmdb_id: 11, title: 'Star Wars', last_updated: '2025-01-01T00:00:00.000Z' },
        { tmdb_id: 680, title: 'Pulp Fiction', last_updated: '2025-01-02T00:00:00.000Z' },
      ],
    });

    const metrics = await app.handler({}, {});

    const queryCalls = ddbMock.commandCalls(QueryCommand);
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].args[0].input.Limit).toBe(5);
    expect(mockFetchStream.mock.calls).toEqual([[11], [680]]);
    expect(metrics).toEqual({
      movies_examined: 2,
      movies_updated: 2,
      movies_failed: 0,
      rate_limited: false,
      quota_low: false,
      api_quota_remaining: 500,
    });
  });

  it('uses STREAM_REFRESH_LIMIT env var parsed as integer when provided', async () => {
    process.env.STREAM_REFRESH_LIMIT = '25';
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await app.handler({}, {});

    const queryCalls = ddbMock.commandCalls(QueryCommand);
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].args[0].input.Limit).toBe(25);
    expect(mockFetchStream).not.toHaveBeenCalled();
  });

  it.each(['51', '100', '99999'])(
    'caps STREAM_REFRESH_LIMIT "%s" at maximum of 50',
    async (highLimit) => {
      process.env.STREAM_REFRESH_LIMIT = highLimit;
      ddbMock.on(QueryCommand).resolves({ Items: [] });

      await app.handler({}, {});

      const queryCalls = ddbMock.commandCalls(QueryCommand);
      expect(queryCalls).toHaveLength(1);
      expect(queryCalls[0].args[0].input.Limit).toBe(50);
    }
  );

  it.each(['not-a-number', '0', '-5', ''])(
    'falls back to default limit of 5 when STREAM_REFRESH_LIMIT is "%s"',
    async (invalidLimit) => {
      process.env.STREAM_REFRESH_LIMIT = invalidLimit;
      ddbMock.on(QueryCommand).resolves({ Items: [] });

      await app.handler({}, {});

      const queryCalls = ddbMock.commandCalls(QueryCommand);
      expect(queryCalls).toHaveLength(1);
      expect(queryCalls[0].args[0].input.Limit).toBe(5);
    }
  );

  it('stops the batch cleanly on a 429 rate-limit response without fetching remaining movies', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { tmdb_id: 11, title: 'Star Wars' },
        { tmdb_id: 115, title: 'The Big Lebowski' },
        { tmdb_id: 680, title: 'Pulp Fiction' },
      ],
    });
    mockFetchStream.mockResolvedValueOnce({
      ok: false,
      rateLimited: true,
      retryAfter: '60',
      quotaRemaining: 0,
    });

    const metrics = await app.handler({}, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(1);
    expect(metrics).toEqual({
      movies_examined: 1,
      movies_updated: 0,
      movies_failed: 1,
      rate_limited: true,
      quota_low: false,
      api_quota_remaining: 0,
    });
  });

  it('continues processing remaining movies when a non-rate-limit failure occurs', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { tmdb_id: 11, title: 'Missing Movie' },
        { tmdb_id: 115, title: 'The Big Lebowski' },
      ],
    });
    mockFetchStream
      .mockResolvedValueOnce({ ok: false, rateLimited: false, quotaRemaining: 499 })
      .mockResolvedValueOnce({ ok: true, rateLimited: false, quotaRemaining: 498 });

    const metrics = await app.handler({}, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(2);
    expect(metrics).toEqual({
      movies_examined: 2,
      movies_updated: 1,
      movies_failed: 1,
      rate_limited: false,
      quota_low: false,
      api_quota_remaining: 498,
    });
  });

  it('stops batch early when remaining API quota reaches STREAM_REFRESH_QUOTA_RESERVE', async () => {
    process.env.STREAM_REFRESH_QUOTA_RESERVE = '25';
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { tmdb_id: 11, title: 'Star Wars' },
        { tmdb_id: 115, title: 'The Big Lebowski' },
        { tmdb_id: 680, title: 'Pulp Fiction' },
      ],
    });
    mockFetchStream
      .mockResolvedValueOnce({ ok: true, rateLimited: false, quotaRemaining: 26 })
      .mockResolvedValueOnce({ ok: true, rateLimited: false, quotaRemaining: 25 });

    const metrics = await app.handler({}, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(2);
    expect(metrics).toEqual({
      movies_examined: 2,
      movies_updated: 2,
      movies_failed: 0,
      rate_limited: false,
      quota_low: true,
      api_quota_remaining: 25,
    });
  });

  it('paces fetches according to STREAM_REFRESH_PACING_MS', async () => {
    process.env.STREAM_REFRESH_PACING_MS = '60';
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { tmdb_id: 11, title: 'Star Wars' },
        { tmdb_id: 115, title: 'The Big Lebowski' },
      ],
    });

    const start = Date.now();
    await app.handler({}, {});
    const elapsed = Date.now() - start;

    expect(mockFetchStream).toHaveBeenCalledTimes(2);
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });

  it('skips records with invalid tmdb_id and processes valid ones', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { title: 'Missing ID' },
        { tmdb_id: -5, title: 'Negative ID' },
        { tmdb_id: 680, title: 'Pulp Fiction' },
      ],
    });

    const metrics = await app.handler({}, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(1);
    expect(mockFetchStream).toHaveBeenCalledWith(680);
    expect(metrics.movies_examined).toBe(1);
    expect(metrics.movies_updated).toBe(1);
  });

  it('catches DynamoDB query errors without throwing', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('DynamoDB unavailable'));

    const metrics = await app.handler({}, {});

    expect(mockFetchStream).not.toHaveBeenCalled();
    expect(metrics.movies_examined).toBe(0);
  });

  it('catches unexpected fetchStream rejections without aborting non-rate-limited items', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { tmdb_id: 11, title: 'Star Wars' },
        { tmdb_id: 115, title: 'The Big Lebowski' },
      ],
    });
    mockFetchStream
      .mockRejectedValueOnce(new Error('Unexpected SDK throw'))
      .mockResolvedValueOnce({ ok: true, rateLimited: false, quotaRemaining: 400 });

    const metrics = await app.handler({}, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(2);
    expect(metrics.movies_failed).toBe(1);
    expect(metrics.movies_updated).toBe(1);
  });
});

describe('packages/streams_refresh/app-lambda.js', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delegates (event, context) directly to app.handler', async () => {
    const handlerSpy = vi.spyOn(app, 'handler').mockResolvedValue('done');
    const event = { source: 'aws.events' };
    const context = { awsRequestId: 'req-789' };

    const result = await appLambda.handler(event, context);

    expect(handlerSpy).toHaveBeenCalledWith(event, context);
    expect(result).toBe('done');
  });
});
