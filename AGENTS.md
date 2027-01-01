# AGENTS.md — rewatchable-streams

Guidelines for coding agents working in `gtracy/rewatchable-streams`.

## Stack & Runtime
- **Runtime:** Node.js **24** (multi-package repo: `bin/`, `utils/`, `infra/`, `packages/*`)
- **Backend & Infra:** AWS Lambda + DynamoDB + S3 + CloudFront managed via **AWS CDK** (`us-east-2`)
- **Frontend:** React + Vite + MUI (`packages/landing-page`)
- **Logging:** Pino (structured JSON)
- **Tests:** Node test runner (fixtures) + Vitest (backend, frontend, infra)

## Setup & Verification Commands
```bash
npm run install:all      # Install dependencies across all packages
npm test                 # Run fixtures + backend + frontend + infra tests
npm run build:frontend   # Build landing page
npm run cdk:synth        # Synthesize CloudFormation stack (no AWS creds needed for synth)
```

## Deploy & Branch Rules
- **Protected `main` branch:** PRs required, force pushes blocked, and all 4 `test.yml` checks must pass before merging.
- **Deploys:** Triggered via GitHub Actions on AWS (`us-east-2`) using OIDC role assumption.

## Security & Code Conventions
- Pass untrusted values through `env:` (never interpolate directly into shell commands in workflows).
- Use `aws-sdk-client-mock` in unit tests; never require live AWS credentials in unit tests.
- Never commit `.env` files, AWS credentials, or API keys.
- Always link PRs to the corresponding GitHub issue (`Closes #<n>`).
