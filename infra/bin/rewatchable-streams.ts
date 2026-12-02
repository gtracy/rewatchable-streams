#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  PROD_ACCOUNT_ID,
  PROD_REGION,
  RewatchableStreamsStack,
} from '../lib/rewatchable-streams-stack';

const app = new cdk.App();

new RewatchableStreamsStack(app, 'RewatchableStreamsStack', {
  env: {
    account: PROD_ACCOUNT_ID,
    region: PROD_REGION,
  },
  description: 'Rewatchable Streams (watchthatpod.com) production infrastructure stack',
});
