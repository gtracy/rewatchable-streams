import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const require = createRequire(import.meta.url);

// Stub streaming-availability before loading utils/streams.js.
const mockGetShow = vi.fn();
const configCalls = [];
const clientCalls = [];

const streamingAvailabilityPath = require.resolve('streaming-availability');
require.cache[streamingAvailabilityPath] = {
  id: streamingAvailabilityPath,
  filename: streamingAvailabilityPath,
  loaded: true,
  exports: {
    Configuration: class MockConfiguration {
      constructor(opts) {
        this.opts = opts;
        configCalls.push(opts);
      }
    },
    Client: class MockClient {
      constructor(cfg) {
        this.cfg = cfg;
        clientCalls.push(cfg);
        this.showsApi = { getShow: mockGetShow };
      }
    },
  },
};

process.env.LOG_LEVEL = 'silent';

const fixtures = require('../../test/fixtures');
const {
  fetchStream,
  filterServices,
  isRateLimitError,
  parseQuotaRemaining,
  logger,
} = require('../streams');

const ddbMock = mockClient(DynamoDBDocumentClient);
const sampleShowDetails = fixtures.loadSample('streamingDetails.json');
const sampleStreamEntry = fixtures.loadSample('stream-entry.json');

describe('utils/streams.js fetchStream', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    ddbMock.reset();
    mockGetShow.mockReset();
    configCalls.length = 0;
    clientCalls.length = 0;
    process.env.MOVIE_OF_THE_NIGHT_API_KEY = 'test-motn-key';
    process.env.DYNAMO_MOVIE_STREAMS_TABLE = 'test-movie-streams';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('fetches show details, filters US streaming options, and saves the transformed item to DynamoDB', async () => {
    const showWithStreams = {
      ...sampleShowDetails,
      streamingOptions: {
        us: [
          sampleStreamEntry,
          {
            ...sampleStreamEntry,
            type: 'buy',
            price: { amount: '14.99', currency: 'USD', formatted: '14.99 USD' },
          },
          {
            service: { id: 'netflix', name: 'Netflix' },
            type: 'subscription',
            link: 'https://www.netflix.com/title/115',
          },
        ],
      },
    };
    mockGetShow.mockResolvedValue(showWithStreams);
    ddbMock.on(PutCommand).resolves({});

    const result = await fetchStream(115);

    expect(result).toEqual({
      ok: true,
      rateLimited: false,
      quotaRemaining: null,
    });
    expect(configCalls).toEqual([{ apiKey: 'test-motn-key' }]);
    expect(clientCalls).toHaveLength(1);
    expect(mockGetShow).toHaveBeenCalledWith({ id: 'movie/115' });

    const putCalls = ddbMock.commandCalls(PutCommand);
    expect(putCalls).toHaveLength(1);
    const putInput = putCalls[0].args[0].input;
    expect(putInput.TableName).toBe('test-movie-streams');
    expect(putInput.Item).toMatchObject({
      id: sampleShowDetails.id,
      imdb_id: sampleShowDetails.imdbId,
      tmdb_id: 115,
      title: sampleShowDetails.title,
      overview: sampleShowDetails.overview,
      releaseYear: sampleShowDetails.releaseYear,
      directors: sampleShowDetails.directors,
      cast: sampleShowDetails.cast,
      genres: sampleShowDetails.genres,
      runtime: sampleShowDetails.runtime,
      imageSet: sampleShowDetails.imageSet.verticalPoster.w240,
      gsi_pk: 'ALL_MOVIES',
      refresh_status: 'ok',
    });
    expect(putInput.Item.last_updated).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(putInput.Item.streamingOptions).toHaveLength(2);
    const appleOption = putInput.Item.streamingOptions.find((s) => s.service.id === 'apple');
    expect(appleOption.type).toBe('rent');
    const netflixOption = putInput.Item.streamingOptions.find((s) => s.service.id === 'netflix');
    expect(netflixOption.type).toBe('subscription');
  });

  it('extracts RapidAPI remaining quota via post middleware when supported by showsApi', async () => {
    const fakeHeaders = new Headers({
      'x-ratelimit-requests-remaining': '742',
    });
    const fakeStreamingClient = () => ({
      showsApi: {
        withPostMiddleware(postFn) {
          return {
            async getShow(args) {
              await postFn({ response: { headers: fakeHeaders } });
              return {
                ...sampleShowDetails,
                streamingOptions: { us: [sampleStreamEntry] },
              };
            },
          };
        },
      },
    });
    ddbMock.on(PutCommand).resolves({});

    const result = await fetchStream(115, { createStreamingClient: fakeStreamingClient });

    expect(result).toEqual({
      ok: true,
      rateLimited: false,
      quotaRemaining: 742,
    });
  });

  it('falls back to MOVIE_STREAMS_TABLE when DYNAMO_MOVIE_STREAMS_TABLE is unset', async () => {
    delete process.env.DYNAMO_MOVIE_STREAMS_TABLE;
    process.env.MOVIE_STREAMS_TABLE = 'fallback-movie-streams';
    mockGetShow.mockResolvedValue({
      ...sampleShowDetails,
      streamingOptions: { us: [sampleStreamEntry] },
    });
    ddbMock.on(PutCommand).resolves({});

    const result = await fetchStream(115);

    expect(result.ok).toBe(true);
    expect(ddbMock.commandCalls(PutCommand)[0].args[0].input.TableName).toBe(
      'fallback-movie-streams'
    );
  });

  it('saves empty streamingOptions and advances last_updated when US streaming options are absent or empty on a valid show', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    mockGetShow
      .mockResolvedValueOnce({
        ...sampleShowDetails,
        streamingOptions: { gb: [sampleStreamEntry] },
      })
      .mockResolvedValueOnce({
        ...sampleShowDetails,
        streamingOptions: { us: [] },
      });
    ddbMock.on(PutCommand).resolves({});

    const res1 = await fetchStream(115);
    const res2 = await fetchStream(116);

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const putCalls = ddbMock.commandCalls(PutCommand);
    expect(putCalls).toHaveLength(2);
    expect(putCalls[0].args[0].input.Item.tmdb_id).toBe(115);
    expect(putCalls[0].args[0].input.Item.streamingOptions).toEqual([]);
    expect(putCalls[0].args[0].input.Item.last_updated).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(putCalls[1].args[0].input.Item.tmdb_id).toBe(116);
    expect(putCalls[1].args[0].input.Item.streamingOptions).toEqual([]);
  });

  it('catches 429 rate-limit errors with sanitized pino logs, bumps last_updated keyed by numeric tmdb_id, and returns rateLimited=true', async () => {
    const errorSpy = vi.spyOn(logger, 'error');
    const apiErr = new Error('Response returned an error code');
    apiErr.name = 'ResponseError';
    apiErr.response = {
      status: 429,
      headers: new Headers({
        authorization: 'Bearer secret-token',
        'x-rapidapi-key': 'super-secret-motn-key',
        'retry-after': '60',
        'x-ratelimit-requests-remaining': '0',
      }),
    };
    mockGetShow.mockRejectedValue(apiErr);
    ddbMock.on(UpdateCommand).resolves({});

    const result = await fetchStream(115);

    expect(result).toEqual({
      ok: false,
      rateLimited: true,
      retryAfter: '60',
      quotaRemaining: 0,
      statusCode: 429,
      errorMessage: 'HTTP 429: Response returned an error code',
    });
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);

    // Must key UpdateCommand by numeric tmdb_id (the actual partition key) with attribute_exists guard
    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    expect(updateCalls).toHaveLength(1);
    const updateInput = updateCalls[0].args[0].input;
    expect(updateInput.TableName).toBe('test-movie-streams');
    expect(updateInput.Key).toEqual({ tmdb_id: 115 });
    expect(updateInput.ConditionExpression).toBe('attribute_exists(tmdb_id)');
    expect(updateInput.ExpressionAttributeValues[':st']).toBe('failed');
    expect(updateInput.ExpressionAttributeValues[':pk']).toBe('ALL_MOVIES');
    expect(updateInput.ExpressionAttributeValues[':lu']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(updateInput.ExpressionAttributeValues[':err']).toContain('HTTP 429');

    expect(errorSpy).toHaveBeenCalledWith(
      {
        tmdbId: 115,
        errorName: 'ResponseError',
        errorMessage: 'Response returned an error code',
        statusCode: 429,
      },
      'Error fetching streaming details'
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret-token');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('super-secret-motn-key');
  });

  it('ignores ConditionalCheckFailedException when marking failure for a brand-new movie not yet in movie_streams', async () => {
    const condErr = new Error('The conditional request failed');
    condErr.name = 'ConditionalCheckFailedException';
    mockGetShow.mockRejectedValue(new Error('404 Not Found'));
    ddbMock.on(UpdateCommand).rejects(condErr);

    const result = await fetchStream(99999);

    expect(result.ok).toBe(false);
    expect(result.rateLimited).toBe(false);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it('catches DynamoDB PutCommand errors without throwing or issuing UpdateCommand', async () => {
    mockGetShow.mockResolvedValue({
      ...sampleShowDetails,
      streamingOptions: { us: [sampleStreamEntry] },
    });
    ddbMock.on(PutCommand).rejects(new Error('DynamoDB write failed'));

    const result = await fetchStream(115);

    expect(result.ok).toBe(false);
    expect(result.rateLimited).toBe(false);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('safely handles API responses missing imageSet when US streaming options exist', async () => {
    mockGetShow.mockResolvedValue({
      id: '266',
      title: 'Partial Payload',
      imageSet: null,
      streamingOptions: { us: [sampleStreamEntry] },
    });
    ddbMock.on(PutCommand).resolves({});

    const result = await fetchStream(115);

    expect(result.ok).toBe(true);
    const putCalls = ddbMock.commandCalls(PutCommand);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].args[0].input.Item.imageSet).toBeUndefined();
    expect(putCalls[0].args[0].input.Item.streamingOptions).toHaveLength(1);
    expect(putCalls[0].args[0].input.Item.tmdb_id).toBe(115);
  });

  it('safely handles API responses with null streamingOptions without clobbering PutCommand and advances queue via UpdateCommand', async () => {
    mockGetShow.mockResolvedValue({
      id: '266',
      title: 'Partial Payload',
      imageSet: null,
      streamingOptions: null,
    });
    ddbMock.on(UpdateCommand).resolves({});

    const result = await fetchStream(115);

    expect(result.ok).toBe(false);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.Key).toEqual({ tmdb_id: 115 });
  });

  it('safely handles null API response without PutCommand and advances queue via UpdateCommand', async () => {
    mockGetShow.mockResolvedValue(null);
    ddbMock.on(UpdateCommand).resolves({});

    const result = await fetchStream(115);

    expect(result.ok).toBe(false);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.Key).toEqual({ tmdb_id: 115 });
  });
});

describe('utils/streams.js helpers (isRateLimitError, parseQuotaRemaining)', () => {
  it('detects 429 status codes across fetch ResponseError, axios, AWS SDK, and message text', () => {
    expect(isRateLimitError(null)).toBe(false);
    expect(isRateLimitError({ status: 429 })).toBe(true);
    expect(isRateLimitError({ statusCode: 429 })).toBe(true);
    expect(isRateLimitError({ response: { status: 429 } })).toBe(true);
    expect(isRateLimitError({ $metadata: { httpStatusCode: 429 } })).toBe(true);
    expect(isRateLimitError(new Error('Too Many Requests'))).toBe(true);
    expect(isRateLimitError(new Error('Monthly quota exceeded'))).toBe(true);
    expect(isRateLimitError(new Error('404 Not Found'))).toBe(false);
  });

  it('parses remaining quota from both Fetch Headers and plain header objects', () => {
    expect(parseQuotaRemaining(null)).toBeNull();
    expect(parseQuotaRemaining(new Headers({ 'X-RateLimit-Requests-Remaining': '128' }))).toBe(128);
    expect(parseQuotaRemaining({ 'x-ratelimit-remaining': '15' })).toBe(15);
    expect(parseQuotaRemaining({ 'x-ratelimit-remaining': 'not-a-number' })).toBeNull();
  });
});

describe('utils/streams.js filterServices', () => {
  it('returns an empty array for empty input', () => {
    expect(filterServices([])).toEqual([]);
  });

  it('deduplicates by service.id and prioritizes subscription over rent and buy', () => {
    const services = [
      { service: { id: 'prime' }, type: 'buy', link: 'buy-link' },
      { service: { id: 'prime' }, type: 'rent', link: 'rent-link' },
      { service: { id: 'prime' }, type: 'subscription', link: 'sub-link' },
    ];
    const result = filterServices(services);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('subscription');
    expect(result[0].link).toBe('sub-link');
  });

  it('prioritizes rent over buy regardless of input order', () => {
    const buyFirst = filterServices([
      { service: { id: 'apple' }, type: 'buy' },
      { service: { id: 'apple' }, type: 'rent' },
    ]);
    expect(buyFirst).toHaveLength(1);
    expect(buyFirst[0].type).toBe('rent');

    const rentFirst = filterServices([
      { service: { id: 'apple' }, type: 'rent' },
      { service: { id: 'apple' }, type: 'buy' },
    ]);
    expect(rentFirst).toHaveLength(1);
    expect(rentFirst[0].type).toBe('rent');
  });

  it('keeps distinct services separate', () => {
    const services = [
      { service: { id: 'apple' }, type: 'rent' },
      { service: { id: 'netflix' }, type: 'subscription' },
      { service: { id: 'prime' }, type: 'buy' },
    ];
    const result = filterServices(services);
    expect(result).toHaveLength(3);
    expect(result.map((s) => s.service.id)).toEqual(['apple', 'netflix', 'prime']);
  });

  it('prefers known type over unknown type and does not overwrite known type with unknown type', () => {
    const unknownThenKnown = filterServices([
      { service: { id: 'hulu' }, type: 'addon' },
      { service: { id: 'hulu' }, type: 'buy' },
    ]);
    expect(unknownThenKnown[0].type).toBe('buy');

    const knownThenUnknown = filterServices([
      { service: { id: 'hulu' }, type: 'buy' },
      { service: { id: 'hulu' }, type: 'addon' },
    ]);
    expect(knownThenUnknown[0].type).toBe('buy');
  });

  it('preserves the first entry when both entries have unknown types', () => {
    const result = filterServices([
      { service: { id: 'tubi' }, type: 'free', link: 'first' },
      { service: { id: 'tubi' }, type: 'addon', link: 'second' },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].link).toBe('first');
  });
});
