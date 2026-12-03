import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export const PROD_ACCOUNT_ID = '315817266687';
export const PROD_REGION = 'us-east-2';
export const LIVE_CLOUDFRONT_DISTRIBUTION_ID = 'E3UTGKV2VWOXDQ';
export const LIVE_CLOUDFRONT_OAC_ID = 'E37NWW31HH6LV2';
export const LIVE_RESPONSE_HEADERS_POLICY_ID = 'f7915199-1e8b-4e0e-b132-f3386c8b72fa';
export const LIVE_ACM_CERT_ARN =
  'arn:aws:acm:us-east-1:315817266687:certificate/9edfe1a0-c31d-4961-8e23-39157fddb2ef';
export const LIVE_REST_API_ID = 'lyv84who21';
export const LIVE_REST_API_ROOT_RESOURCE_ID = '4jl3o28lt9';
export const LIVE_REST_API_DEPLOYMENT_ID = '9xmvv0';
export const LIVE_STREAM_FETCH_ESM_UUID = '67999e96-1dc5-41a1-b532-f4378029a88e';
export const LIVE_BUILD_JSON_ESM_UUID = '4082e5bd-4ae3-4bec-b0ff-d235997d4a6e';

export const WATCHTHATPOD_CSP_CONNECT_BASE =
  "connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://cloudflareinsights.com https://rewatchables.s3.us-east-2.amazonaws.com";

export function buildWatchThatPodCsp(apiEndpointOrigin?: string): string {
  const connectSrc = apiEndpointOrigin
    ? `${WATCHTHATPOD_CSP_CONNECT_BASE} ${apiEndpointOrigin}`
    : `${WATCHTHATPOD_CSP_CONNECT_BASE} https://lyv84who21.execute-api.us-east-2.amazonaws.com`;
  return [
    "default-src 'self'",
    "script-src 'self' 'sha256-3v/upYekEAQ9KRdUJiJGpbb31z0juSUVe1HswjX5x5U=' https://www.googletagmanager.com https://www.google-analytics.com https://static.cloudflareinsights.com",
    connectSrc,
    "img-src 'self' data: https:",
    "media-src 'self' https:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

export const WATCHTHATPOD_CSP = buildWatchThatPodCsp();

export const SUBDIRECTORY_INDEX_CF_FUNCTION_CODE = `function handler(event) {
  var request = event.request;
  var uri = request.uri;

  if (uri.startsWith('/movie/') || uri.startsWith('/streaming/')) {
    if (uri.endsWith('/')) {
      request.uri += 'index.html';
    } else if (!uri.includes('.')) {
      request.uri += '/index.html';
    }
  }

  return request;
}`;

export interface RewatchableStreamsStackProps extends cdk.StackProps {
  /**
   * When true (or when `-c importMode=true` is passed), synthesizes only the 21 existing
   * importable production resources with `DeletionPolicy: Retain` and existing IAM role ARNs
   * so `cdk import` adopts the entire production stack in-place before running `cdk deploy`.
   */
  readonly importMode?: boolean;
}

export class RewatchableStreamsStack extends cdk.Stack {
  public readonly podcastMoviesTable: dynamodb.Table;
  public readonly movieStreamsTable: dynamodb.Table;
  public readonly bucket: s3.Bucket;
  public readonly rssPollingFunction: nodejs.NodejsFunction;
  public readonly streamFetchFunction: nodejs.NodejsFunction;
  public readonly streamRefreshFunction: nodejs.NodejsFunction;
  public readonly buildJsonFunction: nodejs.NodejsFunction;
  public readonly fetchUrlFunction: nodejs.NodejsFunction;

  constructor(scope: Construct, id: string, props?: RewatchableStreamsStackProps) {
    super(scope, id, props);

    const contextImportMode = this.node.tryGetContext('importMode');
    const isImportMode =
      props?.importMode === true ||
      contextImportMode === true ||
      contextImportMode === 'true';

    const repoRoot = path.resolve(__dirname, '../..');
    const rootBinDir = path.join(repoRoot, 'node_modules/.bin');
    const rootEsbuildBin = path.join(rootBinDir, 'esbuild');
    const infraEsbuildBin = path.resolve(__dirname, '../node_modules/.bin/esbuild');
    if (!fs.existsSync(rootEsbuildBin) && fs.existsSync(infraEsbuildBin)) {
      fs.mkdirSync(rootBinDir, { recursive: true });
      fs.symlinkSync(infraEsbuildBin, rootEsbuildBin);
    }

    // =========================================================================
    // 1. DynamoDB Tables (RemovalPolicy.RETAIN)
    // =========================================================================
    this.podcastMoviesTable = new dynamodb.Table(this, 'PodcastMoviesTable', {
      tableName: 'podcast_movies',
      partitionKey: {
        name: 'pod_guid',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.movieStreamsTable = new dynamodb.Table(this, 'MovieStreamsTable', {
      tableName: 'movie_streams',
      partitionKey: {
        name: 'tmdb_id',
        type: dynamodb.AttributeType.NUMBER,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.movieStreamsTable.addGlobalSecondaryIndex({
      indexName: 'last_updated-index',
      partitionKey: {
        name: 'gsi_pk',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'last_updated',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // =========================================================================
    // 2. S3 Bucket (RemovalPolicy.RETAIN)
    // =========================================================================
    this.bucket = new s3.Bucket(this, 'RewatchablesBucket', {
      bucketName: 'rewatchables',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      cors: [
        {
          allowedHeaders: ['*'],
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: [
            'https://watchthatpod.com',
            'https://www.watchthatpod.com',
            'https://d17j4vszgpwat2.cloudfront.net',
          ],
          exposedHeaders: ['ETag', 'x-amz-meta-custom-header'],
          maxAge: 3000,
        },
      ],
    });

    // =========================================================================
    // 3. CloudFront & Edge Resources (RemovalPolicy.RETAIN)
    // =========================================================================
    const webappOac = new cloudfront.CfnOriginAccessControl(this, 'WebappOac', {
      originAccessControlConfig: {
        name: 'rewatchables-webapp-oac',
        description: 'OAC for rewatchables webapp',
        originAccessControlOriginType: 's3',
        signingBehavior: 'always',
        signingProtocol: 'sigv4',
      },
    });
    webappOac.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const subdirectoryIndexFunction = new cloudfront.Function(
      this,
      'SubdirectoryIndexFunction',
      {
        functionName: 'watchthatpod-subdirectory-index',
        comment: 'Rewrites /movie/* and /streaming/* directory requests to index.html',
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        code: cloudfront.FunctionCode.fromInline(SUBDIRECTORY_INDEX_CF_FUNCTION_CODE),
      }
    );
    subdirectoryIndexFunction.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const securityHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
      this,
      'SecurityHeadersPolicy',
      {
        responseHeadersPolicyName: 'rewatchables-security-headers-policy',
        comment: 'Security response headers policy for watchthatpod.com CloudFront distribution',
        securityHeadersBehavior: {
          contentSecurityPolicy: {
            contentSecurityPolicy: WATCHTHATPOD_CSP,
            override: true,
          },
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.seconds(31536000),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
          contentTypeOptions: {
            override: true,
          },
          referrerPolicy: {
            referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
            override: true,
          },
          frameOptions: {
            frameOption: cloudfront.HeadersFrameOption.DENY,
            override: true,
          },
        },
      }
    );
    securityHeadersPolicy.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const distribution = new cloudfront.CfnDistribution(this, 'WebappDistribution', {
      distributionConfig: {
        enabled: true,
        comment: 'CloudFront distribution for rewatchables webapp - correct origin path',
        defaultRootObject: 'index.html',
        aliases: ['watchthatpod.com'],
        priceClass: 'PriceClass_100',
        httpVersion: 'http2',
        ipv6Enabled: true,
        origins: [
          {
            id: 'S3-rewatchables-webapp',
            domainName: 'rewatchables.s3.us-east-2.amazonaws.com',
            originPath: '/webapp',
            originAccessControlId: webappOac.attrId,
            s3OriginConfig: {
              originAccessIdentity: '',
            },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'S3-rewatchables-webapp',
          viewerProtocolPolicy: 'redirect-to-https',
          allowedMethods: ['HEAD', 'GET'],
          cachedMethods: ['HEAD', 'GET'],
          compress: true,
          forwardedValues: {
            queryString: false,
            cookies: {
              forward: 'none',
            },
          },
          minTtl: 0,
          defaultTtl: 86400,
          maxTtl: 31536000,
          responseHeadersPolicyId: securityHeadersPolicy.responseHeadersPolicyId,
          functionAssociations: [
            {
              eventType: 'viewer-request',
              functionArn: subdirectoryIndexFunction.functionArn,
            },
          ],
        },
        customErrorResponses: [
          {
            errorCode: 403,
            responseCode: 404,
            responsePagePath: '/404.html',
            errorCachingMinTtl: 300,
          },
          {
            errorCode: 404,
            responseCode: 404,
            responsePagePath: '/404.html',
            errorCachingMinTtl: 300,
          },
        ],
        viewerCertificate: {
          acmCertificateArn: LIVE_ACM_CERT_ARN,
          sslSupportMethod: 'sni-only',
          minimumProtocolVersion: 'TLSv1.2_2021',
        },
      },
    });
    distribution.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // =========================================================================
    // 4. SSM Parameter Store Lookups
    //    (Omitted during importMode=true because `cdk import` strips template
    //     Parameters when creating the IMPORT changeset; `cdk deploy` applies them)
    // =========================================================================
    const tmdbApiKey = isImportMode
      ? 'IMPORT_PLACEHOLDER'
      : ssm.StringParameter.valueForStringParameter(this, '/rewatchables/prod/TMDB_API_KEY');
    const motnApiKey = isImportMode
      ? 'IMPORT_PLACEHOLDER'
      : ssm.StringParameter.valueForStringParameter(
          this,
          '/rewatchables/prod/MOVIE_OF_THE_NIGHT_API_KEY'
        );

    // =========================================================================
    // 5. Lambda Functions (NodejsFunction, Node 22, local esbuild)
    // =========================================================================
    const existingRunnerRoleArn = `arn:aws:iam::${PROD_ACCOUNT_ID}:role/rewatchables-runner`;
    const existingRssReaderRoleArn = `arn:aws:iam::${PROD_ACCOUNT_ID}:role/rewatchables-rss-reader`;

    const existingRunnerRole = isImportMode
      ? iam.Role.fromRoleArn(this, 'ExistingRewatchablesRunnerRole', existingRunnerRoleArn, {
          mutable: false,
        })
      : undefined;

    const existingRssReaderRole = isImportMode
      ? iam.Role.fromRoleArn(
          this,
          'ExistingRewatchablesRssReaderRole',
          existingRssReaderRoleArn,
          { mutable: false }
        )
      : undefined;

    const defaultBundling: nodejs.BundlingOptions = {
      forceDockerBundling: false,
      externalModules: [
        '@aws-sdk/client-cloudfront',
        '@aws-sdk/client-dynamodb',
        '@aws-sdk/client-lambda',
        '@aws-sdk/client-s3',
        '@aws-sdk/lib-dynamodb',
      ],
      target: 'node24',
      ...(isImportMode ? {} : { banner: '// managed-by-cdk' }),
    };

    // 5.1 rewatchables-rss-polling
    this.rssPollingFunction = new nodejs.NodejsFunction(this, 'RssPollingFunction', {
      functionName: 'rewatchables-rss-polling',
      description: 'Polls The Rewatchables RSS feed and stores new movie episodes in DynamoDB',
      runtime: lambda.Runtime.NODEJS_24_X,
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, 'packages/rss_polling/package-lock.json'),
      entry: path.join(repoRoot, 'packages/rss_polling/app-lambda.js'),
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(300),
      role: existingRunnerRole,
      bundling: defaultBundling,
      environment: {
        NODE_ENV: 'prod',
        DYNAMO_PODCAST_MOVIES_TABLE: this.podcastMoviesTable.tableName,
        PODCAST_MOVIES_TABLE: this.podcastMoviesTable.tableName,
        TMDB_API_KEY: tmdbApiKey,
      },
    });
    this.rssPollingFunction.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // 5.2 rewatchables-stream-fetch
    this.streamFetchFunction = new nodejs.NodejsFunction(this, 'StreamFetchFunction', {
      functionName: 'rewatchables-stream-fetch',
      description: 'Fetches streaming availability for newly inserted podcast_movies records',
      runtime: lambda.Runtime.NODEJS_24_X,
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, 'packages/streams_fetch/package-lock.json'),
      entry: path.join(repoRoot, 'packages/streams_fetch/app-lambda.js'),
      handler: 'handler',
      memorySize: 128,
      timeout: cdk.Duration.seconds(30),
      role: existingRssReaderRole,
      bundling: defaultBundling,
      environment: {
        NODE_ENV: 'prod',
        DYNAMO_MOVIE_STREAMS_TABLE: this.movieStreamsTable.tableName,
        MOVIE_OF_THE_NIGHT_API_KEY: motnApiKey,
        BUILD_JSON_FUNCTION_NAME: 'rewatchables-build-JSON',
      },
    });
    this.streamFetchFunction.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // 5.3 rewatchables-stream-refresh (daily batch via EventBridge)
    this.streamRefreshFunction = new nodejs.NodejsFunction(this, 'StreamRefreshFunction', {
      functionName: 'rewatchables-stream-refresh',
      description: 'Refreshes streaming availability for the oldest movie_streams records',
      runtime: lambda.Runtime.NODEJS_24_X,
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, 'packages/streams_refresh/package-lock.json'),
      entry: path.join(repoRoot, 'packages/streams_refresh/app-lambda.js'),
      handler: 'handler',
      memorySize: 128,
      timeout: cdk.Duration.seconds(180),
      role: existingRssReaderRole,
      bundling: defaultBundling,
      environment: {
        NODE_ENV: 'prod',
        DYNAMO_MOVIE_STREAMS_TABLE: this.movieStreamsTable.tableName,
        MOVIE_STREAMS_TABLE: this.movieStreamsTable.tableName,
        MOVIE_OF_THE_NIGHT_API_KEY: motnApiKey,
        STREAM_REFRESH_LIMIT: '25',
        STREAM_REFRESH_PACING_MS: '500',
        STREAM_REFRESH_QUOTA_RESERVE: '25',
      },
    });
    this.streamRefreshFunction.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // 5.4 rewatchables-build-JSON
    this.buildJsonFunction = new nodejs.NodejsFunction(this, 'BuildJsonFunction', {
      functionName: 'rewatchables-build-JSON',
      description: 'Generates JSON data for rewatchable streams website',
      runtime: lambda.Runtime.NODEJS_24_X,
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, 'packages/www_job/package-lock.json'),
      entry: path.join(repoRoot, 'packages/www_job/app-lambda.js'),
      handler: 'handler',
      memorySize: 512,
      timeout: cdk.Duration.seconds(300),
      role: existingRunnerRole,
      bundling: defaultBundling,
      environment: {
        NODE_ENV: 'prod',
        PODCAST_MOVIES_TABLE: this.podcastMoviesTable.tableName,
        MOVIE_STREAMS_TABLE: this.movieStreamsTable.tableName,
        S3_BUCKET: this.bucket.bucketName,
        S3_KEY: 'data_files/podcast_movie_data.json',
        WEBAPP_PREFIX: 'webapp',
        CLOUDFRONT_DISTRIBUTION_ID: LIVE_CLOUDFRONT_DISTRIBUTION_ID,
      },
    });
    this.buildJsonFunction.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // 5.5 rewatchables-fetch_url
    this.fetchUrlFunction = new nodejs.NodejsFunction(this, 'FetchUrlFunction', {
      functionName: 'rewatchables-fetch_url',
      description: 'Generates signed URLs for podcast data JSON file',
      runtime: lambda.Runtime.NODEJS_24_X,
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, 'packages/fetch_url/package-lock.json'),
      entry: path.join(repoRoot, 'packages/fetch_url/app-lambda.js'),
      handler: 'handler',
      memorySize: 128,
      timeout: cdk.Duration.seconds(30),
      role: existingRunnerRole,
      bundling: defaultBundling,
      environment: {
        NODE_ENV: 'prod',
        S3_BUCKET: this.bucket.bucketName,
        S3_KEY: 'data_files/podcast_movie_data.json',
        URL_EXPIRY_SECONDS: '3600',
      },
    });
    this.fetchUrlFunction.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // =========================================================================
    // 6. Least-Privilege IAM, Event Triggers, S3 Bucket Policy & API Gateway
    //    (Created in normal deploy mode; omitted during `-c importMode=true`)
    // =========================================================================
    let fetchUrlApiEndpointValue = `https://${LIVE_REST_API_ID}.execute-api.${this.region}.amazonaws.com/prod/`;

    if (!isImportMode) {
      // 6.1 EventBridge Rules -> rss-polling (hourly), stream-refresh (daily 09:15 UTC), build-JSON (daily 09:25 UTC)
      const rssPollingRule = new events.CfnRule(this, 'RssPollingHourlyRule', {
        name: 'rewatchables-rss-polling-hourly',
        description: 'Polls The Rewatchables RSS feed every hour at minute 2',
        scheduleExpression: 'cron(2 * * * ? *)',
        state: 'ENABLED',
        targets: [
          {
            id: 'rewatchables-rss-polling-target',
            arn: this.rssPollingFunction.functionArn,
          },
        ],
      });

      const streamRefreshRule = new events.CfnRule(this, 'StreamRefreshDailyRule', {
        name: 'rewatchables-stream-refresh-daily',
        description:
          'Refreshes streaming availability for the 25 oldest movie_streams records daily at 09:15 UTC',
        scheduleExpression: 'cron(15 9 * * ? *)',
        state: 'ENABLED',
        targets: [
          {
            id: 'rewatchables-stream-refresh-target',
            arn: this.streamRefreshFunction.functionArn,
          },
        ],
      });

      const buildJsonRule = new events.CfnRule(this, 'BuildJsonDailyRule', {
        name: 'rewatchables-build-json-daily',
        description:
          'Rebuilds podcast_movie_data.json, static HTML pages, and SEO artifacts daily at 09:25 UTC after stream refresh',
        scheduleExpression: 'cron(25 9 * * ? *)',
        state: 'ENABLED',
        targets: [
          {
            id: 'rewatchables-build-json-target',
            arn: this.buildJsonFunction.functionArn,
          },
        ],
      });

      // 6.2 DynamoDB Stream EventSourceMapping (podcast_movies -> rewatchables-stream-fetch)
      // Note: rewatchables-build-JSON is intentionally decoupled from movie_streams's
      // DynamoDB Stream to avoid multi-shard fan-out and redundant CloudFront invalidations;
      // it runs once daily via BuildJsonDailyRule and asynchronously after new inserts in streams_fetch.
      new lambda.CfnEventSourceMapping(this, 'StreamFetchEventSourceMapping', {
        eventSourceArn: this.podcastMoviesTable.tableStreamArn,
        functionName: this.streamFetchFunction.functionArn,
        startingPosition: 'LATEST',
        batchSize: 100,
        maximumBatchingWindowInSeconds: 10,
        maximumRetryAttempts: 3,
        bisectBatchOnFunctionError: true,
        enabled: true,
      });

      // 6.3 S3 Bucket Policy on `rewatchables`
      this.bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'AllowCloudFrontServicePrincipal',
          effect: iam.Effect.ALLOW,
          principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
          actions: ['s3:GetObject'],
          resources: [this.bucket.arnForObjects('webapp/*')],
          conditions: {
            StringEquals: {
              'AWS:SourceArn': `arn:aws:cloudfront::${PROD_ACCOUNT_ID}:distribution/${distribution.ref}`,
            },
          },
        })
      );

      this.bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'AllowFetchUrlLambdaRole',
          effect: iam.Effect.ALLOW,
          principals: [new iam.ArnPrincipal(this.fetchUrlFunction.role!.roleArn)],
          actions: ['s3:GetObject'],
          resources: [this.bucket.arnForObjects('data_files/*')],
        })
      );
      if (this.bucket.policy) {
        this.bucket.policy.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      }

      // 7.1 rewatchables-rss-polling permissions
      this.podcastMoviesTable.grantReadWriteData(this.rssPollingFunction);
      this.rssPollingFunction.addPermission('AllowEventBridgeHourlyInvoke', {
        principal: new iam.ServicePrincipal('events.amazonaws.com'),
        action: 'lambda:InvokeFunction',
        sourceArn: rssPollingRule.attrArn,
      });

      // 7.2 rewatchables-stream-fetch permissions (DynamoDB stream read + movie_streams write + async build-JSON invoke)
      this.podcastMoviesTable.grantStreamRead(this.streamFetchFunction);
      this.movieStreamsTable.grantWriteData(this.streamFetchFunction);
      this.buildJsonFunction.grantInvoke(this.streamFetchFunction);

      // 7.3 rewatchables-stream-refresh permissions & EventBridge invoke permission
      this.movieStreamsTable.grantReadWriteData(this.streamRefreshFunction);
      this.streamRefreshFunction.addPermission('AllowEventBridgeDailyInvoke', {
        principal: new iam.ServicePrincipal('events.amazonaws.com'),
        action: 'lambda:InvokeFunction',
        sourceArn: streamRefreshRule.attrArn,
      });

      // 7.4 rewatchables-build-JSON permissions (EventBridge daily invoke + table read + S3 + CloudFront)
      this.podcastMoviesTable.grantReadData(this.buildJsonFunction);
      this.movieStreamsTable.grantReadData(this.buildJsonFunction);
      this.buildJsonFunction.addPermission('AllowEventBridgeDailyInvoke', {
        principal: new iam.ServicePrincipal('events.amazonaws.com'),
        action: 'lambda:InvokeFunction',
        sourceArn: buildJsonRule.attrArn,
      });
      this.buildJsonFunction.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadIndexHtmlForSeoInjection',
          effect: iam.Effect.ALLOW,
          actions: ['s3:GetObject'],
          resources: [this.bucket.arnForObjects('webapp/index.html')],
        })
      );
      this.buildJsonFunction.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'WriteDataAndSeoArtifacts',
          effect: iam.Effect.ALLOW,
          actions: ['s3:PutObject'],
          resources: [
            this.bucket.arnForObjects('data_files/*'),
            this.bucket.arnForObjects('webapp/*'),
          ],
        })
      );
      this.buildJsonFunction.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'InvalidateSeoPaths',
          effect: iam.Effect.ALLOW,
          actions: ['cloudfront:CreateInvalidation'],
          resources: [
            `arn:aws:cloudfront::${PROD_ACCOUNT_ID}:distribution/${LIVE_CLOUDFRONT_DISTRIBUTION_ID}`,
          ],
        })
      );

      // 7.5 rewatchables-fetch_url permissions & API Gateway
      this.fetchUrlFunction.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadPodcastMovieDataObject',
          effect: iam.Effect.ALLOW,
          actions: ['s3:GetObject'],
          resources: [this.bucket.arnForObjects('data_files/podcast_movie_data.json')],
        })
      );

      const fetchUrlApi = new apigateway.RestApi(this, 'FetchUrlApi', {
        restApiName: 'rewatchables-fetch-url-api',
        description: 'Signed S3 URL endpoint for Watch That Pod (watchthatpod.com)',
        cloudWatchRole: false,
        endpointConfiguration: {
          types: [apigateway.EndpointType.EDGE],
        },
        deployOptions: {
          stageName: 'prod',
        },
        defaultCorsPreflightOptions: {
          allowOrigins: ['https://watchthatpod.com', 'https://www.watchthatpod.com'],
          allowMethods: ['GET', 'OPTIONS'],
          allowHeaders: ['Content-Type'],
        },
      });
      fetchUrlApi.root.addMethod(
        'GET',
        new apigateway.LambdaIntegration(this.fetchUrlFunction)
      );
      fetchUrlApiEndpointValue = fetchUrlApi.url;

      // Update CloudFront CSP connect-src to allow both the legacy and CDK-managed API Gateway URLs
      const cfnHeadersPolicy = securityHeadersPolicy.node.defaultChild as cloudfront.CfnResponseHeadersPolicy;
      cfnHeadersPolicy.addPropertyOverride(
        'ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy',
        buildWatchThatPodCsp(
          `https://${fetchUrlApi.restApiId}.execute-api.${this.region}.amazonaws.com https://lyv84who21.execute-api.us-east-2.amazonaws.com`
        )
      );
    }

    // =========================================================================
    // 8. Stack Outputs
    // =========================================================================
    new cdk.CfnOutput(this, 'PodcastMoviesTableName', {
      value: this.podcastMoviesTable.tableName,
    });
    new cdk.CfnOutput(this, 'MovieStreamsTableName', {
      value: this.movieStreamsTable.tableName,
    });
    new cdk.CfnOutput(this, 'RewatchablesBucketName', {
      value: this.bucket.bucketName,
    });
    new cdk.CfnOutput(this, 'CloudFrontDistributionId', {
      value: distribution.ref,
    });
    new cdk.CfnOutput(this, 'FetchUrlApiEndpoint', {
      description: 'API Gateway endpoint URL for rewatchables-fetch_url',
      value: fetchUrlApiEndpointValue,
    });
  }
}
