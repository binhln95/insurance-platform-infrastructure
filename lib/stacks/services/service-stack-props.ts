import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { EnvironmentConfig } from '../../config/environment-config';

/** What every service stack gets from the platform stacks. */
export interface ServiceStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly cluster: ecs.ICluster;
  readonly capacityProvider: ecs.AsgCapacityProvider;
  readonly namespace: servicediscovery.INamespace;
  readonly githubProvider: iam.IOpenIdConnectProvider;
  /** Shared RDS master secret; only for services that own a database. */
  readonly databaseSecret?: secretsmanager.ISecret;
}
