import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  LIVE_ACM_CERT_ARN,
  LIVE_CLOUDFRONT_DISTRIBUTION_ID,
  PROD_ACCOUNT_ID,
  PROD_REGION,
  RewatchableStreamsStack,
  WATCHTHATPOD_CSP,
} from '../lib/rewatchable-streams-stack';

describe('RewatchableStreamsStack', () => {
  let normalTemplate: Template;
  let importTemplate: Template;

  beforeAll(() => {
    const normalApp = new cdk.App();
    const normalStack = new RewatchableStreamsStack(normalApp, 'RewatchableStreamsStack', {
      env: { account: PROD_ACCOUNT_ID, region: PROD_REGION },
    });
    normalTemplate = Template.fromStack(normalStack);

    const importApp = new cdk.App({
      context: { importMode: 'true' },
    });
    const importStack = new RewatchableStreamsStack(importApp, 'RewatchableStreamsStack', {
      env: { account: PROD_ACCOUNT_ID, region: PROD_REGION },
    });
    importTemplate = Template.fromStack(importStack);
  });

  describe('Normal Deployment Mode', () => {
    it('configures podcast_movies and movie_streams DynamoDB tables with PAY_PER_REQUEST, streams, and RETAIN policy', () => {
      normalTemplate.resourceCountIs('AWS::DynamoDB::Table', 2);

      normalTemplate.hasResource('AWS::DynamoDB::Table', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          TableName: 'podcast_movies',
          BillingMode: 'PAY_PER_REQUEST',
          KeySchema: [{ AttributeName: 'pod_guid', KeyType: 'HASH' }],
          StreamSpecification: {
            StreamViewType: 'NEW_AND_OLD_IMAGES',
          },
        },
      });

      normalTemplate.hasResource('AWS::DynamoDB::Table', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          TableName: 'movie_streams',
          BillingMode: 'PAY_PER_REQUEST',
          KeySchema: [{ AttributeName: 'tmdb_id', KeyType: 'HASH' }],
          StreamSpecification: {
            StreamViewType: 'NEW_AND_OLD_IMAGES',
          },
          GlobalSecondaryIndexes: [
            {
              IndexName: 'last_updated-index',
              KeySchema: [
                { AttributeName: 'gsi_pk', KeyType: 'HASH' },
                { AttributeName: 'last_updated', KeyType: 'RANGE' },
              ],
              Projection: {
                ProjectionType: 'ALL',
              },
            },
          ],
        },
      });
    });

    it('configures the rewatchables S3 bucket with CORS rules and least-privilege bucket policy', () => {
      normalTemplate.hasResource('AWS::S3::Bucket', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          BucketName: 'rewatchables',
          CorsConfiguration: {
            CorsRules: [
              {
                AllowedHeaders: ['*'],
                AllowedMethods: ['GET', 'HEAD'],
                AllowedOrigins: [
                  'https://watchthatpod.com',
                  'https://www.watchthatpod.com',
                  'https://d17j4vszgpwat2.cloudfront.net',
                ],
                ExposedHeaders: ['ETag', 'x-amz-meta-custom-header'],
                MaxAge: 3000,
              },
            ],
          },
        },
      });

      normalTemplate.hasResourceProperties('AWS::S3::BucketPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Sid: 'AllowCloudFrontServicePrincipal',
              Effect: 'Allow',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 's3:GetObject',
            }),
            Match.objectLike({
              Sid: 'AllowFetchUrlLambdaRole',
              Effect: 'Allow',
              Action: 's3:GetObject',
            }),
          ]),
        },
      });
    });

    it('configures CloudFront OAC, subdirectory rewrite Function, PR #80 CSP ResponseHeadersPolicy, and Distribution', () => {
      normalTemplate.hasResource('AWS::CloudFront::OriginAccessControl', {
        DeletionPolicy: 'Retain',
        Properties: {
          OriginAccessControlConfig: {
            Name: 'rewatchables-webapp-oac',
            OriginAccessControlOriginType: 's3',
            SigningBehavior: 'always',
            SigningProtocol: 'sigv4',
            Description: 'OAC for rewatchables webapp',
          },
        },
      });

      normalTemplate.hasResource('AWS::CloudFront::Function', {
        DeletionPolicy: 'Retain',
        Properties: {
          Name: 'watchthatpod-subdirectory-index',
          AutoPublish: true,
          FunctionConfig: {
            Comment: 'Rewrites /movie/* and /streaming/* directory requests to index.html',
            Runtime: 'cloudfront-js-2.0',
          },
          FunctionCode: Match.stringLikeRegexp("uri\\.startsWith\\('/movie/'\\)"),
        },
      });

      normalTemplate.hasResource('AWS::CloudFront::ResponseHeadersPolicy', {
        DeletionPolicy: 'Retain',
        Properties: {
          ResponseHeadersPolicyConfig: {
            Name: 'rewatchables-security-headers-policy',
            SecurityHeadersConfig: {
              ContentSecurityPolicy: {
                ContentSecurityPolicy: {
                  'Fn::Join': [
                    '',
                    Match.arrayWith([
                      Match.stringLikeRegexp(
                        "sha256-3v/upYekEAQ9KRdUJiJGpbb31z0juSUVe1HswjX5x5U="
                      ),
                    ]),
                  ],
                },
                Override: true,
              },
              StrictTransportSecurity: {
                AccessControlMaxAgeSec: 31536000,
                IncludeSubdomains: true,
                Preload: true,
                Override: true,
              },
              ContentTypeOptions: { Override: true },
              ReferrerPolicy: {
                ReferrerPolicy: 'strict-origin-when-cross-origin',
                Override: true,
              },
              FrameOptions: {
                FrameOption: 'DENY',
                Override: true,
              },
            },
          },
        },
      });

      expect(WATCHTHATPOD_CSP).toContain(
        "'sha256-3v/upYekEAQ9KRdUJiJGpbb31z0juSUVe1HswjX5x5U='"
      );
      expect(WATCHTHATPOD_CSP).toContain('https://static.cloudflareinsights.com');

      normalTemplate.hasResource('AWS::CloudFront::Distribution', {
        DeletionPolicy: 'Retain',
        Properties: {
          DistributionConfig: Match.objectLike({
            Enabled: true,
            Aliases: ['watchthatpod.com'],
            DefaultRootObject: 'index.html',
            PriceClass: 'PriceClass_100',
            Origins: [
              Match.objectLike({
                DomainName: 'rewatchables.s3.us-east-2.amazonaws.com',
                OriginPath: '/webapp',
              }),
            ],
            CustomErrorResponses: [
              {
                ErrorCachingMinTTL: 300,
                ErrorCode: 403,
                ResponseCode: 404,
                ResponsePagePath: '/404.html',
              },
              {
                ErrorCachingMinTTL: 300,
                ErrorCode: 404,
                ResponseCode: 404,
                ResponsePagePath: '/404.html',
              },
            ],
            ViewerCertificate: {
              AcmCertificateArn: LIVE_ACM_CERT_ARN,
              MinimumProtocolVersion: 'TLSv1.2_2021',
              SslSupportMethod: 'sni-only',
            },
          }),
        },
      });
    });

    it('configures all 5 Node.js 24 Lambda functions with corrected timeouts, memory sizes, and SSM parameters', () => {
      normalTemplate.resourceCountIs('AWS::Lambda::Function', 5);

      // 1. rewatchables-rss-polling (300s, 256MB, both DYNAMO_PODCAST_MOVIES_TABLE and PODCAST_MOVIES_TABLE)
      normalTemplate.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'rewatchables-rss-polling',
        Runtime: 'nodejs24.x',
        MemorySize: 256,
        Timeout: 300,
        Environment: {
          Variables: Match.objectLike({
            NODE_ENV: 'prod',
            DYNAMO_PODCAST_MOVIES_TABLE: Match.anyValue(),
            PODCAST_MOVIES_TABLE: Match.anyValue(),
            TMDB_API_KEY: Match.anyValue(),
          }),
        },
      });

      // 2. rewatchables-stream-fetch (30s timeout fix, 128MB, MOTN key from SSM, async build-JSON trigger)
      normalTemplate.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'rewatchables-stream-fetch',
        Runtime: 'nodejs24.x',
        MemorySize: 128,
        Timeout: 30,
        Environment: {
          Variables: Match.objectLike({
            NODE_ENV: 'prod',
            DYNAMO_MOVIE_STREAMS_TABLE: Match.anyValue(),
            MOVIE_OF_THE_NIGHT_API_KEY: Match.anyValue(),
            BUILD_JSON_FUNCTION_NAME: 'rewatchables-build-JSON',
          }),
        },
      });

      // 3. rewatchables-stream-refresh (180s, 128MB, MOTN key wired from SSM, daily batch=25, pacing=500ms, reserve=25)
      normalTemplate.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'rewatchables-stream-refresh',
        Runtime: 'nodejs24.x',
        MemorySize: 128,
        Timeout: 180,
        Environment: {
          Variables: Match.objectLike({
            NODE_ENV: 'prod',
            DYNAMO_MOVIE_STREAMS_TABLE: Match.anyValue(),
            MOVIE_STREAMS_TABLE: Match.anyValue(),
            MOVIE_OF_THE_NIGHT_API_KEY: Match.anyValue(),
            STREAM_REFRESH_LIMIT: '25',
            STREAM_REFRESH_PACING_MS: '500',
            STREAM_REFRESH_QUOTA_RESERVE: '25',
          }),
        },
      });

      // 4. rewatchables-build-JSON (300s timeout fix, 512MB, CLOUDFRONT_DISTRIBUTION_ID)
      normalTemplate.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'rewatchables-build-JSON',
        Runtime: 'nodejs24.x',
        MemorySize: 512,
        Timeout: 300,
        Environment: {
          Variables: Match.objectLike({
            NODE_ENV: 'prod',
            PODCAST_MOVIES_TABLE: Match.anyValue(),
            MOVIE_STREAMS_TABLE: Match.anyValue(),
            S3_BUCKET: Match.anyValue(),
            S3_KEY: 'data_files/podcast_movie_data.json',
            WEBAPP_PREFIX: 'webapp',
            CLOUDFRONT_DISTRIBUTION_ID: LIVE_CLOUDFRONT_DISTRIBUTION_ID,
          }),
        },
      });

      // 5. rewatchables-fetch_url (30s, 128MB)
      normalTemplate.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'rewatchables-fetch_url',
        Runtime: 'nodejs24.x',
        MemorySize: 128,
        Timeout: 30,
        Environment: {
          Variables: Match.objectLike({
            NODE_ENV: 'prod',
            S3_BUCKET: Match.anyValue(),
            S3_KEY: 'data_files/podcast_movie_data.json',
            URL_EXPIRY_SECONDS: '3600',
          }),
        },
      });
    });

    it('schedules rss-polling hourly, stream-refresh daily (09:15 UTC), and build-JSON daily (09:25 UTC) via EventBridge', () => {
      normalTemplate.resourceCountIs('AWS::Events::Rule', 3);
      normalTemplate.hasResourceProperties('AWS::Events::Rule', {
        Name: 'rewatchables-rss-polling-hourly',
        ScheduleExpression: 'cron(2 * * * ? *)',
        State: 'ENABLED',
      });
      normalTemplate.hasResourceProperties('AWS::Events::Rule', {
        Name: 'rewatchables-stream-refresh-daily',
        ScheduleExpression: 'cron(15 9 * * ? *)',
        State: 'ENABLED',
      });
      normalTemplate.hasResourceProperties('AWS::Events::Rule', {
        Name: 'rewatchables-build-json-daily',
        ScheduleExpression: 'cron(25 9 * * ? *)',
        State: 'ENABLED',
      });
    });

    it('configures only podcast_movies DynamoDB Stream for stream-fetch and decouples build-JSON from movie_streams stream', () => {
      normalTemplate.resourceCountIs('AWS::Lambda::EventSourceMapping', 1);

      normalTemplate.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
        StartingPosition: 'LATEST',
        BatchSize: 100,
        MaximumBatchingWindowInSeconds: 10,
        MaximumRetryAttempts: 3,
        BisectBatchOnFunctionError: true,
      });

      // stream-fetch is granted least-privilege lambda:InvokeFunction on build-JSON
      normalTemplate.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: 'lambda:InvokeFunction',
            }),
          ]),
        },
      });
    });

    it('configures separate least-privilege IAM roles per Lambda and API Gateway GET/OPTIONS endpoints', () => {
      normalTemplate.resourceCountIs('AWS::IAM::Role', 5);
      normalTemplate.resourceCountIs('AWS::ApiGateway::RestApi', 1);

      normalTemplate.hasResourceProperties('AWS::ApiGateway::RestApi', {
        Name: 'rewatchables-fetch-url-api',
        EndpointConfiguration: {
          Types: ['EDGE'],
        },
      });

      normalTemplate.hasResourceProperties('AWS::ApiGateway::Stage', {
        StageName: 'prod',
      });

      normalTemplate.hasResourceProperties('AWS::ApiGateway::Method', {
        HttpMethod: 'GET',
      });

      normalTemplate.hasResourceProperties('AWS::ApiGateway::Method', {
        HttpMethod: 'OPTIONS',
      });
    });
  });

  describe('Import Mode (-c importMode=true)', () => {
    it('synthesizes all 12 existing importable production resources with DeletionPolicy: Retain', () => {
      const templateJson = importTemplate.toJSON();
      const resources = templateJson.Resources as Record<
        string,
        { Type: string; DeletionPolicy?: string; Properties?: Record<string, unknown> }
      >;

      const resourceEntries = Object.entries(resources).filter(
        ([, res]) => res.Type !== 'AWS::CDK::Metadata'
      );

      expect(resourceEntries).toHaveLength(12);

      for (const [logicalId, res] of resourceEntries) {
        expect(res.DeletionPolicy, `${logicalId} must have DeletionPolicy: Retain`).toBe('Retain');
      }

      // Must not synthesize non-importable IAM roles, IAM policies, bucket policies, triggers, or API Gateway during import
      importTemplate.resourceCountIs('AWS::IAM::Role', 0);
      importTemplate.resourceCountIs('AWS::IAM::Policy', 0);
      importTemplate.resourceCountIs('AWS::Lambda::Permission', 0);
      importTemplate.resourceCountIs('AWS::Lambda::EventSourceMapping', 0);
      importTemplate.resourceCountIs('AWS::Events::Rule', 0);
      importTemplate.resourceCountIs('AWS::S3::BucketPolicy', 0);
      importTemplate.resourceCountIs('AWS::ApiGateway::RestApi', 0);
    });

    it('keeps identical logical IDs between importMode=true and normal mode and matches import-mapping.json', () => {
      const mappingPath = path.resolve(__dirname, '../import-mapping.json');
      const importMapping = JSON.parse(fs.readFileSync(mappingPath, 'utf8')) as Record<
        string,
        Record<string, string>
      >;

      const importResources = importTemplate.toJSON().Resources as Record<string, unknown>;
      const normalResources = normalTemplate.toJSON().Resources as Record<string, unknown>;

      const mappingLogicalIds = Object.keys(importMapping).sort();
      const synthesizedImportIds = Object.keys(importResources)
        .filter((id) => id !== 'CDKMetadata')
        .sort();

      expect(mappingLogicalIds).toEqual(synthesizedImportIds);

      for (const logicalId of mappingLogicalIds) {
        expect(
          normalResources[logicalId],
          `Logical ID ${logicalId} must exist in normal mode for in-place deploy transition`
        ).toBeDefined();
      }
    });
  });
});
