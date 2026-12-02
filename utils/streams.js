'use strict';

const fs = require('fs');
const path = require('path');
const streamingAvailability = require('streaming-availability');

const envPath = path.resolve(__dirname, '../.env.json');
if (fs.existsSync(envPath)) {
    require('dotenv-json')({ path: envPath });
}
const config = require('../config');
const logger = require('pino')(config.getLogConfig());

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

function getMovieStreamsTableName() {
    return (
        process.env.DYNAMO_MOVIE_STREAMS_TABLE ||
        process.env.MOVIE_STREAMS_TABLE ||
        'movie_streams'
    );
}

function defaultCreateStreamingClient(apiKey) {
    return new streamingAvailability.Client(
        new streamingAvailability.Configuration({
            apiKey,
        })
    );
}

function getHeader(headers, name) {
    if (!headers) {
        return undefined;
    }
    if (typeof headers.get === 'function') {
        const val = headers.get(name);
        return val !== null && val !== undefined ? val : undefined;
    }
    if (typeof headers === 'object') {
        const lower = name.toLowerCase();
        for (const [key, val] of Object.entries(headers)) {
            if (key.toLowerCase() === lower && val !== undefined && val !== null) {
                return val;
            }
        }
    }
    return undefined;
}

function parseQuotaRemaining(headers) {
    const raw =
        getHeader(headers, 'x-ratelimit-requests-remaining') ??
        getHeader(headers, 'x-ratelimit-remaining');
    if (raw === undefined || raw === null || raw === '') {
        return null;
    }
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function getErrorStatusCode(error) {
    return (
        error?.status ??
        error?.statusCode ??
        error?.response?.status ??
        error?.$metadata?.httpStatusCode
    );
}

function isRateLimitError(error) {
    if (!error) {
        return false;
    }
    if (getErrorStatusCode(error) === 429) {
        return true;
    }
    return /\b429\b|rate limit|too many requests|quota exceeded/i.test(
        String(error.message || '')
    );
}

function sanitizeErrorSummary(error) {
    const statusCode = getErrorStatusCode(error);
    const rawMessage = String(error?.message || error || 'unknown error').trim();
    const prefix = statusCode ? `HTTP ${statusCode}: ` : '';
    const combined = rawMessage.startsWith(`HTTP ${statusCode}`)
        ? rawMessage
        : `${prefix}${rawMessage}`;
    return combined.slice(0, 500);
}

/**
 * Bump `last_updated` and record failure metadata on an existing `movie_streams`
 * item (partition key `tmdb_id` Number) so a failing title advances to the back
 * of `last_updated-index` instead of starving the refresh queue.
 *
 * Uses `ConditionExpression: 'attribute_exists(tmdb_id)'` so failed initial
 * lookups from `streams_fetch` / `backfill-streams` do not insert empty shell
 * items missing movie metadata.
 */
async function markRefreshFailed(docClient, tableName, tmdb_id, error) {
    const numericTmdbId = Number(tmdb_id);
    if (!Number.isInteger(numericTmdbId) || numericTmdbId <= 0) {
        return false;
    }

    try {
        await docClient.send(
            new UpdateCommand({
                TableName: tableName,
                Key: { tmdb_id: numericTmdbId },
                ConditionExpression: 'attribute_exists(tmdb_id)',
                UpdateExpression:
                    'SET last_updated = :lu, gsi_pk = :pk, refresh_status = :st, refresh_error = :err',
                ExpressionAttributeValues: {
                    ':lu': new Date().toISOString(),
                    ':pk': 'ALL_MOVIES',
                    ':st': 'failed',
                    ':err': sanitizeErrorSummary(error),
                },
            })
        );
        logger.info(
            { tmdbId: numericTmdbId, tableName },
            'Marked movie stream refresh as failed and advanced last_updated'
        );
        return true;
    } catch (updateError) {
        if (updateError?.name === 'ConditionalCheckFailedException') {
            logger.debug(
                { tmdbId: numericTmdbId, tableName },
                'Skipped marking failed refresh because movie does not exist in table yet'
            );
            return false;
        }
        logger.error(
            {
                tmdbId: numericTmdbId,
                tableName,
                errorName: updateError?.name,
                errorMessage: updateError?.message,
            },
            'Could not mark movie stream refresh as failed'
        );
        return false;
    }
}

/**
 * Fetch streaming details for a TMDB ID and persist them in DynamoDB.
 *
 * Always resolves to a structured status object (never throws) so batch callers
 * can track metrics, enforce pacing/quota limits, and keep the queue moving.
 *
 * @param {number} tmdb_id
 * @param {object} [deps] - optional dependency overrides for testing
 */
module.exports.fetchStream = async function fetchStream(tmdb_id, deps = {}) {
    const client = new DynamoDBClient(config.getAWSConfig());
    const docClient = DynamoDBDocumentClient.from(client);
    const tableName = getMovieStreamsTableName();

    const movie_id = 'movie/' + tmdb_id;
    logger.debug({ tmdbId: tmdb_id }, 'Looking up movie streaming details');

    let responseHeaders = null;
    let streamingDetails;

    try {
        const createStreamingClient = deps.createStreamingClient || defaultCreateStreamingClient;
        const apiClient = createStreamingClient(process.env.MOVIE_OF_THE_NIGHT_API_KEY);
        let showsApi = apiClient.showsApi;
        if (showsApi && typeof showsApi.withPostMiddleware === 'function') {
            showsApi = showsApi.withPostMiddleware(async ({ response }) => {
                if (response && response.headers) {
                    responseHeaders = response.headers;
                }
            });
        }
        streamingDetails = await showsApi.getShow({ id: movie_id });
    } catch (error) {
        const statusCode = getErrorStatusCode(error);
        const rateLimited = isRateLimitError(error);
        const retryAfter = getHeader(error?.response?.headers, 'retry-after');
        const quotaRemaining =
            parseQuotaRemaining(error?.response?.headers) ?? parseQuotaRemaining(responseHeaders);

        logger.error(
            {
                tmdbId: tmdb_id,
                errorName: error?.name,
                errorMessage: error?.message,
                statusCode,
            },
            'Error fetching streaming details'
        );

        await markRefreshFailed(docClient, tableName, tmdb_id, error);

        return {
            ok: false,
            rateLimited,
            retryAfter,
            quotaRemaining,
            statusCode,
            errorMessage: sanitizeErrorSummary(error),
        };
    }

    const quotaRemaining = parseQuotaRemaining(responseHeaders);

    if (!streamingDetails) {
        logger.error({ tmdbId: tmdb_id }, 'Empty show details returned');
        const emptyErr = new Error('Empty show details returned');
        await markRefreshFailed(docClient, tableName, tmdb_id, emptyErr);
        return {
            ok: false,
            rateLimited: false,
            quotaRemaining,
            errorMessage: emptyErr.message,
        };
    }

    if (
        !streamingDetails.streamingOptions ||
        typeof streamingDetails.streamingOptions !== 'object' ||
        Array.isArray(streamingDetails.streamingOptions)
    ) {
        logger.error(
            { tmdbId: tmdb_id },
            'Invalid or missing streamingOptions object in show details'
        );
        const payloadErr = new Error('Invalid or missing streamingOptions payload');
        await markRefreshFailed(docClient, tableName, tmdb_id, payloadErr);
        return {
            ok: false,
            rateLimited: false,
            quotaRemaining,
            errorMessage: payloadErr.message,
        };
    }

    logger.info(
        { title: streamingDetails.title, tmdbId: streamingDetails.tmdbId },
        'Grabbed show details'
    );

    const usStreamingOptions = Array.isArray(streamingDetails.streamingOptions.us)
        ? streamingDetails.streamingOptions.us
        : [];

    if (usStreamingOptions.length === 0) {
        logger.warn({ tmdbId: tmdb_id }, 'No streaming options for US; saving empty streamingOptions');
    } else {
        logger.info(
            { tmdbId: tmdb_id, optionCount: usStreamingOptions.length },
            'Fetching streaming options for US'
        );
    }

    const movieStream = {
        id: streamingDetails.id,
        imdb_id: streamingDetails.imdbId,
        tmdb_id: tmdb_id,
        title: streamingDetails.title,
        overview: streamingDetails.overview,
        releaseYear: streamingDetails.releaseYear,
        directors: streamingDetails.directors,
        cast: streamingDetails.cast,
        imageSet: streamingDetails.imageSet?.verticalPoster?.w240,
        ...(streamingDetails.genres !== undefined ? { genres: streamingDetails.genres } : {}),
        ...(streamingDetails.runtime !== undefined ? { runtime: streamingDetails.runtime } : {}),
        streamingOptions: filterServices(usStreamingOptions),
        last_updated: new Date().toISOString(),
        gsi_pk: 'ALL_MOVIES',
        refresh_status: 'ok',
    };

    try {
        await docClient.send(
            new PutCommand({
                TableName: tableName,
                Item: movieStream,
            })
        );
        logger.info(
            { tmdbId: tmdb_id, streamingOptionCount: movieStream.streamingOptions.length },
            'Streaming options saved'
        );
        return {
            ok: true,
            rateLimited: false,
            quotaRemaining,
        };
    } catch (putError) {
        logger.error(
            {
                tmdbId: tmdb_id,
                tableName,
                errorName: putError?.name,
                errorMessage: putError?.message,
            },
            'Error saving streaming options to DynamoDB'
        );
        return {
            ok: false,
            rateLimited: false,
            quotaRemaining,
            errorMessage: sanitizeErrorSummary(putError),
        };
    }
};

function filterServices(services) {
    if (!Array.isArray(services)) {
        return [];
    }

    const filteredServices = {};
    const typeOrder = {
        subscription: 0,
        rent: 1,
        buy: 2,
    };

    for (const service of services) {
        const serviceId = service?.service?.id;
        if (!serviceId) {
            continue;
        }
        const currentBest = filteredServices[serviceId];

        if (!currentBest) {
            filteredServices[serviceId] = service;
        } else {
            const currentTypeOrder = typeOrder[currentBest.type];
            const newTypeOrder = typeOrder[service.type];

            // If the new item has a known type and either current is unknown or new has higher priority, update
            if (
                newTypeOrder !== undefined &&
                (currentTypeOrder === undefined || newTypeOrder < currentTypeOrder)
            ) {
                filteredServices[serviceId] = service;
            }
        }
    }

    return Object.values(filteredServices);
}

module.exports.filterServices = filterServices;
module.exports.isRateLimitError = isRateLimitError;
module.exports.parseQuotaRemaining = parseQuotaRemaining;
module.exports.logger = logger;
