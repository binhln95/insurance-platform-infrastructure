import { EnvironmentConfig } from './environment-config';

export const devConfig: EnvironmentConfig = {
  envName: 'dev',
  region: 'ap-southeast-1',
  availabilityZones: ['ap-southeast-1a', 'ap-southeast-1b'],
  vpcCidr: '10.20.0.0/16',

  ecs: {
    // Router + Identity + Customer + Product + Quotation + one Service Connect proxy per task. t3.small (2 GiB) is too tight
    // for that plus a rolling deployment; measure real usage before going smaller.
    instanceType: 't3.medium',
  },

  database: {
    instanceType: 't4g.micro',
    allocatedStorageGiB: 20,
    backupRetentionDays: 1,
    deletionProtection: false,
  },

  gateway: {
    publicPort: 80,
    // API Gateway calls from AWS addresses that change, so the port stays open. With https: 'cloudFront', set
    // this to 'pl-31a34658' (CloudFront origin-facing prefix list, ap-southeast-1) to close it to direct calls.
    allowedIngress: '0.0.0.0/0',
    // CloudFront would be the better edge, but the account is not yet verified for it (AWS Support case).
    https: 'apiGateway',
    httpsThrottle: { rateLimit: 50, burstLimit: 100 },
    frontendOrigin: 'http://localhost:3000',
  },

  github: {
    owner: 'binhln95',
    ownerId: 24991271,
    repositoryIds: {
      'insurance-platform-infrastructure': 1482264191,
      'insurance-identity-service': 1482324064,
      'insurance-customer-service': 1482281669,
      'insurance-product-service': 1482281837,
      'insurance-quotation-service': 1482282032,
      'insurance-graphql-gateway': 1482324390,
    },
    // The account already has this provider (created by another stack): reuse it.
    existingOidcProviderArn: 'arn:aws:iam::925126087404:oidc-provider/token.actions.githubusercontent.com',
  },
};
