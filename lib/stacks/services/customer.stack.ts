import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { PlatformService } from '../../constructs/service.construct';
import { ServiceStackProps } from './service-stack-props';

/**
 * insurance-customer-service: internal only, reachable from other containers as http://customer:8080.
 * Its task definition lives in insurance-customer-service/deploy/.
 */
export class CustomerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);
    const { config } = props;

    new PlatformService(this, 'Customer', {
      envName: config.envName,
      serviceName: 'customer',
      githubOwner: config.github.owner,
      githubRepository: 'insurance-customer-service',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 8080,
      exposeInternally: true,
      readableSecrets: [props.databaseSecret!],
    });
  }
}
