import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { EnvironmentConfig, ecrRepositoryName, githubMainBranchSubjects, serviceParameterName } from '../config/environment-config';

export interface PlatformServiceProps {
  readonly envName: string;
  /** Short name: ECS service, task family insurance-<env>-<name>, ECR repository, Service Connect DNS name. */
  readonly serviceName: string;
  /** GitHub repository that deploys this service (deploy/service.yaml + the deploy-service workflow). */
  readonly github: EnvironmentConfig['github'];
  readonly githubRepository: string;
  readonly githubProvider: iam.IOpenIdConnectProvider;

  readonly cluster: ecs.ICluster;
  readonly capacityProvider: ecs.AsgCapacityProvider;
  readonly namespace: servicediscovery.INamespace;

  /** Port the application listens on. The service's own task definitions must use the same port. */
  readonly containerPort: number;
  /** Fixed port on the instance (gateway: the public port). Undefined: Docker picks a free one. */
  readonly hostPort?: number;
  /** Offer the service to other tasks as http://<serviceName>:<containerPort> through Service Connect. */
  readonly exposeInternally: boolean;

  /** Secrets the service's containers may read at startup (granted to its execution role). */
  readonly readableSecrets?: secretsmanager.ISecret[];
}

/**
 * Everything a service needs on the platform, created once by the infrastructure:
 *
 *   - the ECS service (desired count, deployment settings, Service Connect name), started with a
 *     placeholder container so the infrastructure can be deployed before any application image exists;
 *   - execution role, task role and log group that the service's own task definitions use;
 *   - the GitHub OIDC role its repository deploys with.
 *
 * From then on the service's repository owns the task definition (image, memory, environment, secrets):
 * its deploy workflow renders deploy/service.yaml, registers a new revision and updates this ECS service.
 * The values it needs are published under /insurance/<env>/<service>/ in SSM.
 *
 * WARNING: CloudFormation does not know about those revisions. Changing this construct's ECS service and
 * redeploying the stack puts the placeholder task definition back; redeploy the service afterwards.
 */
export class PlatformService extends Construct {
  readonly service: ecs.Ec2Service;
  /** Role the application runs as: grant it the AWS permissions it needs (SNS, SQS, ...). */
  readonly taskRole: iam.IRole;

  constructor(scope: Construct, id: string, props: PlatformServiceProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const fixedHostPort = props.hostPort !== undefined;
    const family = `insurance-${props.envName}-${props.serviceName}`;
    const param = (name: string) => serviceParameterName(props.envName, props.serviceName, name);

    const repository = ecr.Repository.fromRepositoryName(this, 'Repository', ecrRepositoryName(props.serviceName));

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/insurance/${props.envName}/${props.serviceName}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Used by the ECS agent to start the container: pull the image, write logs, read the secrets.
    const executionRole = new iam.Role(this, 'ExecutionRole', {
      roleName: `${family}-execution`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    repository.grantPull(executionRole);
    logGroup.grantWrite(executionRole);
    for (const secret of props.readableSecrets ?? []) {
      secret.grantRead(executionRole);
    }

    // Used by the application itself. The service's stack grants it what the application needs (SNS, SQS, ...).
    const taskRole = this.taskRole = new iam.Role(this, 'TaskRole', {
      roleName: `${family}-task`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    // Placeholder revision: answers on the container port so the deployment can be checked end to end.
    const bootstrapTask = new ecs.Ec2TaskDefinition(this, 'BootstrapTask', {
      family,
      networkMode: ecs.NetworkMode.BRIDGE,
      executionRole,
      taskRole,
    });
    bootstrapTask.addContainer('placeholder', {
      containerName: props.serviceName,
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:stable'),
      entryPoint: ['sh', '-c'],
      command: [
        `mkdir -p /www && echo "${props.serviceName}: placeholder, deploy it from ${props.githubRepository}" > /www/index.html` +
        ` && exec httpd -f -p ${props.containerPort} -h /www`,
      ],
      memoryReservationMiB: 16,
      memoryLimitMiB: 64,
      portMappings: [{
        name: 'http',
        containerPort: props.containerPort,
        hostPort: props.hostPort ?? 0,
        protocol: ecs.Protocol.TCP,
        appProtocol: ecs.AppProtocol.http,
      }],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: props.serviceName }),
    });

    this.service = new ecs.Ec2Service(this, 'Service', {
      serviceName: props.serviceName,
      cluster: props.cluster,
      taskDefinition: bootstrapTask,
      desiredCount: 1,
      capacityProviderStrategies: [{ capacityProvider: props.capacityProvider.capacityProviderName, weight: 1 }],
      // A fixed host port cannot be held by two tasks at once: stop the old task before starting the new one
      // (short downtime). A dynamic port lets the new task start first, then the old one stops.
      minHealthyPercent: fixedHostPort ? 0 : 100,
      maxHealthyPercent: fixedHostPort ? 100 : 200,
      circuitBreaker: { enable: true, rollback: true },
      enableExecuteCommand: true, // `aws ecs execute-command` for debugging, through Session Manager
      serviceConnectConfiguration: {
        namespace: props.namespace.namespaceArn,
        // Every revision the service deploys must keep a port mapping named "http".
        services: props.exposeInternally
          ? [{ portMappingName: 'http', discoveryName: props.serviceName, dnsName: props.serviceName, port: props.containerPort }]
          : [],
        logDriver: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: `${props.serviceName}-service-connect` }),
      },
    });

    // Role the service's repository deploys with (GitHub Actions on main, through OIDC).
    const deployRole = new iam.Role(this, 'DeployRole', {
      roleName: `insurance-${props.envName}-deploy-${props.serviceName}`,
      assumedBy: new iam.OpenIdConnectPrincipal(props.githubProvider, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': githubMainBranchSubjects(props.github, props.githubRepository),
        },
      }),
      maxSessionDuration: cdk.Duration.hours(1),
    });
    repository.grantPullPush(deployRole);
    repository.grant(deployRole, 'ecr:DescribeImages');
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ecs:RegisterTaskDefinition', 'ecs:DescribeTaskDefinition'],
      resources: ['*'], // these actions do not support resource-level permissions
    }));
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ecs:UpdateService', 'ecs:DescribeServices'],
      resources: [this.service.serviceArn],
    }));
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [executionRole.roleArn, taskRole.roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
    }));
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [`arn:aws:ssm:${stack.region}:${stack.account}:parameter/insurance/${props.envName}/*`],
    }));

    // What the service's deploy reads to render its task definition.
    const publish = (name: string, value: string, description: string) =>
      new ssm.StringParameter(this, `Param-${name}`, { parameterName: param(name), stringValue: value, description });
    publish('execution-role-arn', executionRole.roleArn, 'ECS task execution role');
    publish('task-role-arn', taskRole.roleArn, 'ECS task role');
    publish('log-group', logGroup.logGroupName, 'CloudWatch log group');

    new cdk.CfnOutput(stack, `${props.serviceName}DeployRoleArn`, { value: deployRole.roleArn });
  }
}
