import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { mockClient } from 'aws-sdk-client-mock';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';

const require = createRequire(import.meta.url);

// Stub utils/streams before loading app.js.
const mockFetchStream = vi.fn();
const utilsStreamsPath = require.resolve('../../../utils/streams');
require.cache[utilsStreamsPath] = {
  id: utilsStreamsPath,
  filename: utilsStreamsPath,
  loaded: true,
  exports: { fetchStream: mockFetchStream },
};

process.env.LOG_LEVEL = 'silent';

const fixtures = require('../../../test/fixtures');
const rootConfig = require('../../../config');
const app = require('../app');
const appLambda = require('../app-lambda');

const lambdaMock = mockClient(LambdaClient);
const samplePodNewImage = fixtures.loadSample('dynamoPod-StarWars.json');

describe('packages/streams_fetch/app.js', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    lambdaMock.reset();
    mockFetchStream.mockReset();
    mockFetchStream.mockResolvedValue({ ok: true, rateLimited: false });
    delete process.env.BUILD_JSON_FUNCTION_NAME;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('calls fetchStream with parsed integer tmdb_id for INSERT records', async () => {
    const event = {
      Records: [
        {
          eventName: 'INSERT',
          dynamodb: {
            NewImage: samplePodNewImage,
          },
        },
      ],
    };

    await app.handler(event, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(1);
    expect(mockFetchStream).toHaveBeenCalledWith(11);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });

  it('triggers a single asynchronous build-JSON invoke after multiple INSERTs when BUILD_JSON_FUNCTION_NAME is set', async () => {
    process.env.BUILD_JSON_FUNCTION_NAME = 'rewatchables-build-JSON';
    lambdaMock.on(InvokeCommand).resolves({ StatusCode: 202 });

    const event = {
      Records: [
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '115' } } } },
        { eventName: 'MODIFY', dynamodb: { NewImage: { tmdb_id: { N: '999' } } } },
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '680' } } } },
      ],
    };

    await app.handler(event, {});

    expect(mockFetchStream.mock.calls).toEqual([[115], [680]]);
    const invokeCalls = lambdaMock.commandCalls(InvokeCommand);
    expect(invokeCalls).toHaveLength(1);
    const invokeInput = invokeCalls[0].args[0].input;
    expect(invokeInput.FunctionName).toBe('rewatchables-build-JSON');
    expect(invokeInput.InvocationType).toBe('Event');
    expect(JSON.parse(Buffer.from(invokeInput.Payload).toString('utf8'))).toEqual({
      source: 'rewatchables.streams_fetch',
      updatedCount: 2,
    });
  });

  it('does not invoke build-JSON when all INSERT stream lookups return ok=false', async () => {
    process.env.BUILD_JSON_FUNCTION_NAME = 'rewatchables-build-JSON';
    mockFetchStream.mockResolvedValue({
      ok: false,
      rateLimited: true,
      errorMessage: 'HTTP 429: Response returned an error code',
    });

    const event = {
      Records: [{ eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '115' } } } }],
    };

    await app.handler(event, {});

    expect(mockFetchStream).toHaveBeenCalledTimes(1);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });

  it('catches and logs async Lambda invoke errors without throwing', async () => {
    process.env.BUILD_JSON_FUNCTION_NAME = 'rewatchables-build-JSON';
    const invokeErr = new Error('Lambda service throttled');
    const errorSpy = vi.spyOn(app.logger, 'error');
    lambdaMock.on(InvokeCommand).rejects(invokeErr);

    const event = {
      Records: [{ eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '115' } } } }],
    };

    await expect(app.handler(event, {})).resolves.toBeUndefined();
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(
      {
        err: invokeErr,
        functionName: 'rewatchables-build-JSON',
        updatedCount: 1,
      },
      'Failed to trigger asynchronous catalog rebuild'
    );
  });

  it('skips MODIFY and REMOVE records without calling fetchStream', async () => {
    process.env.BUILD_JSON_FUNCTION_NAME = 'rewatchables-build-JSON';
    const event = {
      Records: [
        { eventName: 'MODIFY', dynamodb: { NewImage: samplePodNewImage } },
        { eventName: 'REMOVE', dynamodb: { OldImage: samplePodNewImage } },
      ],
    };

    await app.handler(event, {});

    expect(mockFetchStream).not.toHaveBeenCalled();
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });

  it('handles an empty Records array without error', async () => {
    await expect(app.handler({ Records: [] }, {})).resolves.toBeUndefined();
    expect(mockFetchStream).not.toHaveBeenCalled();
  });

  it('catches and logs errors if fetchStream rejects and continues processing remaining records', async () => {
    const apiError = new Error('Stream API failure');
    const errorSpy = vi.spyOn(app.logger, 'error');
    mockFetchStream
      .mockRejectedValueOnce(apiError)
      .mockResolvedValueOnce({ ok: true, rateLimited: false });
    const event = {
      Records: [
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '11' } } } },
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '680' } } } },
      ],
    };

    await expect(app.handler(event, {})).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      { err: apiError, tmdbId: 11 },
      'Error refreshing streaming details'
    );
    expect(mockFetchStream).toHaveBeenCalledTimes(2);
    expect(mockFetchStream.mock.calls).toEqual([[11], [680]]);
  });

  it('handles missing or non-array event.Records without throwing', async () => {
    const warnSpy = vi.spyOn(app.logger, 'warn');

    await expect(app.handler(null, {})).resolves.toBeUndefined();
    await expect(app.handler({}, {})).resolves.toBeUndefined();
    await expect(app.handler({ Records: 'not-an-array' }, {})).resolves.toBeUndefined();

    expect(mockFetchStream).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it('skips poison-pill INSERT records with missing, non-numeric, or non-positive tmdb_id and processes valid ones', async () => {
    const warnSpy = vi.spyOn(app.logger, 'warn');
    const event = {
      Records: [
        null,
        { eventName: 'INSERT' },
        { eventName: 'INSERT', dynamodb: {} },
        { eventName: 'INSERT', dynamodb: { NewImage: {} } },
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: 'not-a-number' } } } },
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '0' } } } },
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '-42' } } } },
        { eventName: 'INSERT', dynamodb: { NewImage: { tmdb_id: { N: '115' } } } },
      ],
    };

    await expect(app.handler(event, {})).resolves.toBeUndefined();
    expect(mockFetchStream).toHaveBeenCalledTimes(1);
    expect(mockFetchStream).toHaveBeenCalledWith(115);
    expect(warnSpy).toHaveBeenCalledTimes(6);
  });
});

describe('root config security settings', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('getSQSConfig returns undefined without calling console.log', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(rootConfig.getSQSConfig('test-queue')).toBeUndefined();
    expect(consoleLogSpy).not.toHaveBeenCalled();
  });

  it('getAWSConfig omits access_id and access_secret in prod mode', () => {
    process.env.NODE_ENV = 'prod';
    process.env.AWS_REGION = 'us-east-2';
    process.env.AWS_ACCESS_ID = 'should-not-appear';
    process.env.AWS_ACCESS_SECRET = 'should-not-appear';

    const awsConfig = rootConfig.getAWSConfig();
    expect(awsConfig).toEqual({ region: 'us-east-2' });
    expect(awsConfig).not.toHaveProperty('access_id');
    expect(awsConfig).not.toHaveProperty('access_secret');
  });

  it('getLogConfig configures pino redact paths for secrets and auth headers', () => {
    const logConfig = rootConfig.getLogConfig();
    expect(logConfig.redact).toEqual(
      expect.arrayContaining([
        '*.access_secret',
        '*.access_id',
        '*.api_key',
        'err.config.url',
        'err.config.headers.Authorization',
        'err.config.headers.authorization',
        'awsConfig.access_secret',
        'awsConfig.access_id',
      ])
    );
  });
});

describe('packages/streams_fetch/app-lambda.js', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delegates (event, context) directly to app.handler', async () => {
    const handlerSpy = vi.spyOn(app, 'handler').mockResolvedValue('ok');
    const event = { Records: [] };
    const context = { awsRequestId: 'req-456' };

    const result = await appLambda.handler(event, context);

    expect(handlerSpy).toHaveBeenCalledWith(event, context);
    expect(result).toBe('ok');
  });
});
