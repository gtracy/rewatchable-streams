'use strict';

const fs = require('fs');
const path = require('path');

const envPath = path.resolve(__dirname, '../../.env.json');
if (fs.existsSync(envPath)) {
    require('dotenv-json')({ path: envPath });
}
const config = require('../../config');
const logger = require('pino')(config.getLogConfig());
const { fetchStream, isRateLimitError } = require('../../utils/streams');

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, QueryCommand } = require('@aws-sdk/lib-dynamodb');

// Quota economics (issue #72):
// Movie of the Night's Free Plan enforces a hard cap of 1,000 requests/month
// plus short-term burst rate limits. Production CDK schedules a daily batch of
// STREAM_REFRESH_LIMIT=25 (~760 calls/month, refreshing ~425 titles every ~17
// days) with 500ms pacing and a 25-request quota reserve so newly published
// podcast episodes (streams_fetch) always retain API headroom.
const DEFAULT_STREAM_REFRESH_LIMIT = 5;
const MAX_STREAM_REFRESH_LIMIT = 50;
const DEFAULT_PACING_MS = 500;
const MAX_PACING_MS = 10000;
const DEFAULT_QUOTA_RESERVE = 25;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRefreshLimit() {
    const parsed = Number.parseInt(process.env.STREAM_REFRESH_LIMIT || '', 10);
    if (Number.isNaN(parsed) || parsed <= 0) {
        return DEFAULT_STREAM_REFRESH_LIMIT;
    }
    return Math.min(parsed, MAX_STREAM_REFRESH_LIMIT);
}

function getPacingMs() {
    const parsed = Number.parseInt(process.env.STREAM_REFRESH_PACING_MS || '', 10);
    if (Number.isNaN(parsed) || parsed < 0) {
        return DEFAULT_PACING_MS;
    }
    return Math.min(parsed, MAX_PACING_MS);
}

function getQuotaReserve() {
    const parsed = Number.parseInt(process.env.STREAM_REFRESH_QUOTA_RESERVE || '', 10);
    if (Number.isNaN(parsed) || parsed < 0) {
        return DEFAULT_QUOTA_RESERVE;
    }
    return parsed;
}

exports.handler = async (event, context, deps) => {
    const limit = getRefreshLimit();
    const pacingMs = getPacingMs();
    const quotaReserve = getQuotaReserve();

    const metrics = {
        movies_examined: 0,
        movies_updated: 0,
        movies_failed: 0,
        rate_limited: false,
        quota_low: false,
        api_quota_remaining: null,
    };

    try {
        const oldestMovies = await getOldestMovieStreams(limit);
        let fetchesAttempted = 0;

        for (let i = 0; i < oldestMovies.length; i++) {
            const movie = oldestMovies[i];
            const tmdbId = Number(movie?.tmdb_id);
            if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
                logger.warn({ movie }, 'Skipping movie record with missing or invalid tmdb_id');
                continue;
            }

            if (fetchesAttempted > 0 && pacingMs > 0) {
                await sleep(pacingMs);
            }

            fetchesAttempted++;
            metrics.movies_examined++;

            try {
                const result = deps
                    ? await fetchStream(tmdbId, deps)
                    : await fetchStream(tmdbId);

                if (result && typeof result.quotaRemaining === 'number') {
                    metrics.api_quota_remaining = result.quotaRemaining;
                }

                if (!result || result.ok) {
                    metrics.movies_updated++;
                } else {
                    metrics.movies_failed++;
                    if (result.rateLimited) {
                        metrics.rate_limited = true;
                        logger.warn(
                            {
                                tmdbId,
                                title: movie.title,
                                retryAfter: result.retryAfter,
                                apiQuotaRemaining: metrics.api_quota_remaining,
                            },
                            'Rate limit (429) from streaming API; stopping refresh batch cleanly'
                        );
                        break;
                    }
                }

                if (
                    i < oldestMovies.length - 1 &&
                    metrics.api_quota_remaining !== null &&
                    metrics.api_quota_remaining <= quotaReserve
                ) {
                    metrics.quota_low = true;
                    logger.warn(
                        {
                            apiQuotaRemaining: metrics.api_quota_remaining,
                            quotaReserve,
                        },
                        'API quota reserve threshold reached; stopping refresh batch early'
                    );
                    break;
                }
            } catch (itemError) {
                metrics.movies_failed++;
                if (typeof isRateLimitError === 'function' && isRateLimitError(itemError)) {
                    metrics.rate_limited = true;
                    logger.warn(
                        { tmdbId, title: movie.title, errorMessage: itemError?.message },
                        'Rate limit error thrown during refresh; stopping refresh batch cleanly'
                    );
                    break;
                }
                logger.error(
                    { err: itemError, tmdbId, title: movie.title },
                    'Unexpected error refreshing movie stream'
                );
            }
        }

        logger.info(
            { ...metrics, refreshCount: metrics.movies_updated },
            'Refreshed movie streams'
        );
    } catch (error) {
        logger.error({ err: error, ...metrics }, 'An error occurred in main execution');
    }

    return metrics;
};

/**
 * Fetches the N oldest records from the movie_streams table using `last_updated-index`.
 *
 * @param {number} limit - The maximum number of records to fetch (e.g., 25).
 * @returns {Promise<Array<object>>} - A list of the oldest movie stream records.
 */
async function getOldestMovieStreams(limit) {
    const client = new DynamoDBClient(config.getAWSConfig());
    const docClient = DynamoDBDocumentClient.from(client);
    const tableName =
        process.env.DYNAMO_MOVIE_STREAMS_TABLE ||
        process.env.MOVIE_STREAMS_TABLE ||
        'movie_streams';
    logger.info({ limit, tableName }, 'Attempting to fetch oldest records');

    const queryCommand = new QueryCommand({
        TableName: tableName,
        IndexName: 'last_updated-index',
        KeyConditionExpression: '#gsi_pk = :pk_val',
        ExpressionAttributeNames: {
            '#gsi_pk': 'gsi_pk',
        },
        ExpressionAttributeValues: {
            ':pk_val': 'ALL_MOVIES',
        },
        ScanIndexForward: true, // true = oldest first
        Limit: limit,
        ProjectionExpression: 'tmdb_id, title, last_updated',
    });

    try {
        const result = await docClient.send(queryCommand);
        logger.info(
            { count: result.Items ? result.Items.length : 0 },
            'Successfully fetched oldest movie stream records'
        );
        return result.Items || [];
    } catch (error) {
        logger.error({ err: error, limit, tableName }, 'Error fetching oldest movie streams');
        throw error;
    }
}

exports.getOldestMovieStreams = getOldestMovieStreams;
exports.getRefreshLimit = getRefreshLimit;
exports.getPacingMs = getPacingMs;
exports.getQuotaReserve = getQuotaReserve;
exports.sleep = sleep;
exports.logger = logger;
