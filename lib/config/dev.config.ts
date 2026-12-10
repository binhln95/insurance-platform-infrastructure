import { EnvironmentConfig } from './environment-config';

export const devConfig: EnvironmentConfig = {
  envName: 'dev',
  region: 'ap-southeast-1',
  availabilityZones: ['ap-southeast-1a', 'ap-southeast-1b'],
  vpcCidr: '10.20.0.0/16',

  ecs: {
    // Router + Identity + Customer + one Service Connect proxy per task. t3.small (2 GiB) is too tight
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
    allowedIngressCidr: '0.0.0.0/0',
    frontendOrigin: 'http://localhost:3000',
  },

  github: {
    owner: 'binhln95',
    // The account already has this provider (created by another stack): reuse it.
    existingOidcProviderArn: 'arn:aws:iam::925126087404:oidc-provider/token.actions.githubusercontent.com',
  },
};
