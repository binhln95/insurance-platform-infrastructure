#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { devConfig } from '../lib/config/dev.config';
import { EnvironmentConfig } from '../lib/config/environment-config';
import { ComputeStack } from '../lib/stacks/compute.stack';
import { DatabaseStack } from '../lib/stacks/database.stack';
import { EcrStack } from '../lib/stacks/ecr.stack';
import { GatewayStack } from '../lib/stacks/gateway.stack';
import { GithubOidcStack } from '../lib/stacks/github-oidc.stack';
import { NetworkStack } from '../lib/stacks/network.stack';
import { CustomerStack } from '../lib/stacks/services/customer.stack';
import { IdentityStack } from '../lib/stacks/services/identity.stack';
import { ProductStack } from '../lib/stacks/services/product.stack';
import { QuotationStack } from '../lib/stacks/services/quotation.stack';

const configs: Record<string, EnvironmentConfig> = { dev: devConfig };

const app = new cdk.App();
const envName: string = app.node.tryGetContext('env') ?? 'dev';
const config = configs[envName];
if (!config) {
  throw new Error(`Unknown env "${envName}". Known: ${Object.keys(configs).join(', ')}`);
}

const env: cdk.Environment = { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region };
const stack = (name: string) => `Insurance-${config.envName}-${name}`;

// --- Platform: shared by every service, changed only from this repository ----------------------------
new EcrStack(app, stack('Ecr'), { env, config });
const github = new GithubOidcStack(app, stack('GithubOidc'), { env, config });
const network = new NetworkStack(app, stack('Network'), { env, config });
const database = new DatabaseStack(app, stack('Database'), {
  env, config, vpc: network.vpc, securityGroup: network.databaseSecurityGroup,
});
const compute = new ComputeStack(app, stack('Compute'), {
  env, config, vpc: network.vpc, securityGroup: network.instanceSecurityGroup,
});

// --- Services: created here once (placeholder container, roles, deploy role) ---------------------------
// After that, each service repository deploys its own task definition from deploy/service.yaml.
const platform = {
  env,
  config,
  cluster: compute.cluster,
  capacityProvider: compute.capacityProvider,
  namespace: compute.namespace,
  githubProvider: github.provider,
};
new IdentityStack(app, stack('Identity'), { ...platform, databaseSecret: database.secret });
new CustomerStack(app, stack('Customer'), { ...platform, databaseSecret: database.secret });
new ProductStack(app, stack('Product'), { ...platform, databaseSecret: database.secret });
// Subscribes to Product's topic through SSM, not a stack reference: deploy Product first.
new QuotationStack(app, stack('Quotation'), { ...platform, databaseSecret: database.secret });
new GatewayStack(app, stack('Gateway'), { ...platform, publicIp: compute.publicIp });

cdk.Tags.of(app).add('project', 'insurance-platform');
cdk.Tags.of(app).add('environment', config.envName);
