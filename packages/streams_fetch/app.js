'use strict';

const fs = require('fs');
const path = require('path');

const envPath = path.resolve(__dirname, '../../.env.json');
if (fs.existsSync(envPath)) {
  require('dotenv-json')({ path: envPath });
}
const config = require('../../config');
const logger = require('pino')(config.getLogConfig());
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');

const fetchStream = require('../../utils/streams').fetchStream;

async function triggerCatalogRebuild(functionName, updatedCount) {
  const region = process.env.AWS_REGION || 'us-east-2';
  const lambdaClient = new LambdaClient({ region });
  try {
    await lambdaClient.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'Event',
        Payload: Buffer.from(
          JSON.stringify({
            source: 'rewatchables.streams_fetch',
            updatedCount,
          })
        ),
      })
    );
    logger.info(
      { functionName, updatedCount },
      'Triggered asynchronous catalog rebuild after new stream inserts'
    );
  } catch (error) {
    logger.error(
      { err: error, functionName, updatedCount },
      'Failed to trigger asynchronous catalog rebuild'
    );
  }
}

exports.handler = async (event, context) => {
  if (!Array.isArray(event?.Records)) {
    logger.warn({ eventType: typeof event }, 'Invalid or missing Records array in event');
    return;
  }

  let updatedCount = 0;

  for (const record of event.Records) {
    if (record?.eventName !== 'INSERT') {
      logger.info({ eventName: record?.eventName }, 'Skipping non-insert event');
      continue;
    }

    let tmdb_id_number;
    try {
      const rawTmdbId = record?.dynamodb?.NewImage?.tmdb_id?.N;
      if (typeof rawTmdbId !== 'string' || !/^\d+$/.test(rawTmdbId.trim())) {
        logger.warn({ rawTmdbId }, 'Skipping record with missing or invalid tmdb_id');
        continue;
      }
      tmdb_id_number = Number.parseInt(rawTmdbId, 10);
      if (!Number.isInteger(tmdb_id_number) || tmdb_id_number <= 0) {
        logger.warn({ rawTmdbId, tmdbId: tmdb_id_number }, 'Skipping record with non-positive tmdb_id');
        continue;
      }
      const result = await fetchStream(tmdb_id_number);
      if (!result || result.ok) {
        updatedCount++;
        logger.info({ tmdbId: tmdb_id_number }, 'Refreshed streaming details for TMDB ID');
      } else {
        logger.warn(
          {
            tmdbId: tmdb_id_number,
            rateLimited: Boolean(result.rateLimited),
            errorMessage: result.errorMessage,
          },
          'Stream lookup failed for newly inserted TMDB ID'
        );
      }
    } catch (error) {
      logger.error({ err: error, tmdbId: tmdb_id_number }, 'Error refreshing streaming details');
    }
  }

  const buildJsonFunctionName = process.env.BUILD_JSON_FUNCTION_NAME;
  if (updatedCount > 0 && buildJsonFunctionName) {
    await triggerCatalogRebuild(buildJsonFunctionName, updatedCount);
  }
};

exports.triggerCatalogRebuild = triggerCatalogRebuild;
exports.logger = logger;
