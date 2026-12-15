import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { serviceParameterName } from '../../config/environment-config';
import { PlatformService } from '../../constructs/service.construct';
import { ServiceStackProps } from './service-stack-props';

/**
 * insurance-product-service: internal only, reachable from other containers as http://product:8080.
 * Its task definition lives in insurance-product-service/deploy/.
 *
 * Also owns the SNS topic the service publishes its domain events to (ProductVersionPublished, ...), through its
 * transactional outbox. Consumers (Policy, Quotation, ...) subscribe their own SQS queues to it and can filter on
 * the `eventType` message attribute. The service reads the topic ARN from SSM (/insurance/<env>/product/events-topic-arn).
 */
export class ProductStack extends cdk.Stack {
  readonly eventsTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);
    const { config } = props;

    const service = new PlatformService(this, 'Product', {
      envName: config.envName,
      serviceName: 'product',
      github: config.github,
      githubRepository: 'insurance-product-service',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 8080,
      exposeInternally: true,
      readableSecrets: [props.databaseSecret!],
    });

    this.eventsTopic = new sns.Topic(this, 'EventsTopic', {
      topicName: `insurance-${config.envName}-product-events`,
      displayName: 'Product catalog domain events',
      enforceSSL: true,
    });
    // The application (task role), not the ECS agent, publishes.
    this.eventsTopic.grantPublish(service.taskRole);

    new ssm.StringParameter(this, 'EventsTopicArnParam', {
      parameterName: serviceParameterName(config.envName, 'product', 'events-topic-arn'),
      stringValue: this.eventsTopic.topicArn,
      description: 'SNS topic for product domain events',
    });

    new cdk.CfnOutput(this, 'EventsTopicArn', { value: this.eventsTopic.topicArn });
  }
}
