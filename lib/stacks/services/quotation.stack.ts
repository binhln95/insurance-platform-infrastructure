import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { serviceParameterName } from '../../config/environment-config';
import { PlatformService } from '../../constructs/service.construct';
import { ServiceStackProps } from './service-stack-props';

export interface QuotationStackProps extends ServiceStackProps {
  /**
   * Subscribe the inbox to the Underwriting service's topic (UnderwritingStarted/Approved/Rejected/...). Not deployed
   * yet: set it once /insurance/<env>/underwriting/events-topic-arn exists.
   */
  readonly consumeUnderwritingEvents?: boolean;
}


/** Event types the Quotation service handles, by producer. Anything else is filtered out by SNS. */
const CONSUMED_EVENTS = {
  product: [
    'ProductSuspended', 'ProductRetired', 'ProductDeactivated', 'ProductReactivated',
    'ProductVersionPublished', 'ProductVersionSuperseded', 'ProductDetailsUpdated', 'ProductUpdated',
  ],
  underwriting: [
    'UnderwritingStarted', 'UnderwritingApproved', 'UnderwritingRejected',
    'UnderwritingMoreInformationRequired', 'UnderwritingReferred',
  ],
};

/**
 * insurance-quotation-service: internal only, reachable from other containers as http://quotation:8080.
 * Its task definition lives in insurance-quotation-service/deploy/.
 *
 * Messaging (the service's outbox publishes, its SQS consumer reads):
 *
 *   insurance-<env>-quotation-events (SNS)  QuotationCreated/Revised/Accepted/..., ApplicationSubmitted (for
 *                                          Underwriting), ApplicationApproved (for Policy). Consumers subscribe their
 *                                          own queues and filter on the `eventType` message attribute.
 *   insurance-<env>-quotation-inbox (SQS)   <- product (and underwriting) topics, raw delivery, eventType filter.
 *   insurance-<env>-quotation-inbox-dlq     after 5 failed receives; kept 14 days for an operator.
 *
 * The service reads the topic ARN and queue URL from SSM (/insurance/<env>/quotation/events-topic-arn, inbox-queue-url).
 *
 * Producers' topics are found through their SSM parameter (/insurance/<env>/<producer>/events-topic-arn), which
 * CloudFormation resolves at deploy time, and not through a cross-stack reference: this stack does not depend on
 * ProductStack, and ProductStack stays free to change its topic. The producer's stack must be deployed first, and a
 * changed topic ARN takes effect on this stack's next deploy.
 */
export class QuotationStack extends cdk.Stack {
  readonly eventsTopic: sns.Topic;
  readonly inboxQueue: sqs.Queue;

  constructor(scope: Construct, id: string, props: QuotationStackProps) {
    super(scope, id, props);
    const { config } = props;
    const prefix = `insurance-${config.envName}-quotation`;

    const service = new PlatformService(this, 'Quotation', {
      envName: config.envName,
      serviceName: 'quotation',
      github: config.github,
      githubRepository: 'insurance-quotation-service',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 8080,
      exposeInternally: true,
      readableSecrets: [props.databaseSecret!],
    });

    // --- Published events -----------------------------------------------------------------------------
    this.eventsTopic = new sns.Topic(this, 'EventsTopic', {
      topicName: `${prefix}-events`,
      displayName: 'Quotation and application domain events',
      enforceSSL: true,
    });
    this.eventsTopic.grantPublish(service.taskRole);

    // --- Consumed events --------------------------------------------------------------------------------
    const deadLetterQueue = new sqs.Queue(this, 'InboxDeadLetterQueue', {
      queueName: `${prefix}-inbox-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });

    this.inboxQueue = new sqs.Queue(this, 'InboxQueue', {
      queueName: `${prefix}-inbox`,
      // Longer than one message takes to process; the consumer extends it (backoff) when a message fails.
      visibilityTimeout: cdk.Duration.seconds(60),
      receiveMessageWaitTime: cdk.Duration.seconds(20),
      retentionPeriod: cdk.Duration.days(4),
      enforceSSL: true,
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: 5 },
    });
    // Receive, delete, and change visibility (retry backoff).
    this.inboxQueue.grantConsumeMessages(service.taskRole);

    const subscribe = (producer: keyof typeof CONSUMED_EVENTS) => {
      const topicArn = ssm.StringParameter.valueForStringParameter(
        this, serviceParameterName(config.envName, producer, 'events-topic-arn'));
      const topic = sns.Topic.fromTopicArn(this, `${producer}EventsTopic`, topicArn);
      topic.addSubscription(new subscriptions.SqsSubscription(this.inboxQueue, {
        rawMessageDelivery: true,
        filterPolicy: { eventType: sns.SubscriptionFilter.stringFilter({ allowlist: CONSUMED_EVENTS[producer] }) },
      }));
    };
    subscribe('product');
    if (props.consumeUnderwritingEvents) {
      subscribe('underwriting');
    }

    // --- Contract with the service's deploy (deploy/environments/<env>.yaml) ---------------------------
    new ssm.StringParameter(this, 'EventsTopicArnParam', {
      parameterName: serviceParameterName(config.envName, 'quotation', 'events-topic-arn'),
      stringValue: this.eventsTopic.topicArn,
      description: 'SNS topic for quotation and application domain events',
    });
    new ssm.StringParameter(this, 'InboxQueueUrlParam', {
      parameterName: serviceParameterName(config.envName, 'quotation', 'inbox-queue-url'),
      stringValue: this.inboxQueue.queueUrl,
      description: 'SQS queue the quotation service consumes (product and underwriting events)',
    });

    new cdk.CfnOutput(this, 'EventsTopicArn', { value: this.eventsTopic.topicArn });
    new cdk.CfnOutput(this, 'InboxQueueUrl', { value: this.inboxQueue.queueUrl });
    new cdk.CfnOutput(this, 'InboxDeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
  }
}
