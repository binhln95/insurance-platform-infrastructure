import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { PlatformService } from '../constructs/service.construct';
import { ServiceStackProps } from './services/service-stack-props';

export interface GatewayStackProps extends ServiceStackProps {
  /** Public address of the ECS instance, for the endpoint output. */
  readonly publicIp: string;
}

/**
 * insurance-graphql-gateway (Apollo Router): the only service published to the internet, on the instance's
 * public port. It is a Service Connect client of identity and customer; where it routes each subgraph is
 * set in insurance-graphql-gateway/deploy/environments/<env>.yaml.
 */
export class GatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);
    const { config } = props;

    new PlatformService(this, 'Gateway', {
      envName: config.envName,
      serviceName: 'gateway',
      githubOwner: config.github.owner,
      githubRepository: 'insurance-graphql-gateway',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 4000,
      hostPort: config.gateway.publicPort,
      exposeInternally: false, // nothing inside calls the gateway
    });

    const portSuffix = config.gateway.publicPort === 80 ? '' : `:${config.gateway.publicPort}`;
    new cdk.CfnOutput(this, 'GraphqlEndpoint', { value: `http://${props.publicIp}${portSuffix}/graphql` });
  }
}
