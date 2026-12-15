import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { EnvironmentConfig, platformParameterName } from '../config/environment-config';

export interface ComputeStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.IVpc;
  readonly securityGroup: ec2.ISecurityGroup;
}

/**
 * ECS cluster backed by exactly one EC2 instance. Every service (gateway, identity, customer, product, quotation) runs as its own
 * ECS service, in its own container, on that instance. Containers find each other through ECS Service Connect
 * (e.g. http://identity:8080), which works with the bridge network mode used here.
 *
 * The instance keeps a fixed public address (Elastic IP), re-attached at boot if the ASG replaces it.
 */
export class ComputeStack extends cdk.Stack {
  readonly cluster: ecs.Cluster;
  readonly capacityProvider: ecs.AsgCapacityProvider;
  readonly namespace: servicediscovery.INamespace;
  /** Elastic IP of the instance. */
  readonly publicIp: string;

  constructor(scope: Construct, id: string, props: ComputeStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `insurance-${config.envName}`,
      vpc: props.vpc,
      containerInsightsV2: ecs.ContainerInsights.DISABLED, // cost; turn on when you need per-task metrics
    });

    this.namespace = this.cluster.addDefaultCloudMapNamespace({
      name: `insurance-${config.envName}.internal`,
      type: servicediscovery.NamespaceType.HTTP,
      useForServiceConnect: true,
    });

    const eip = new ec2.CfnEIP(this, 'GatewayIp', {
      domain: 'vpc',
      tags: [{ key: 'Name', value: `insurance-${config.envName}-ecs` }],
    });
    this.publicIp = eip.ref;

    const role = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        // Shell access through Session Manager instead of SSH (no port 22 open).
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
        // Standard ECS container-instance permissions. The ones CDK adds limit ecs:Poll with an ecs:cluster
        // condition, which the Service Connect agent's polls (on task-set ARNs) do not carry: its proxy is
        // then denied ("Unauthorized to perform ecs:Poll") and every Service Connect task stays PENDING.
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonEC2ContainerServiceforEC2Role'),
      ],
    });
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['ec2:AssociateAddress'],
      resources: ['*'],
    }));

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -eu',
      'TOKEN=$(curl -sX PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 300")',
      'INSTANCE_ID=$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id)',
      'command -v aws >/dev/null || dnf install -y awscli',
      `aws ec2 associate-address --region ${this.region} --allocation-id ${eip.attrAllocationId} --instance-id "$INSTANCE_ID" --allow-reassociation`,
    );

    const launchTemplate = new ec2.LaunchTemplate(this, 'LaunchTemplate', {
      instanceType: new ec2.InstanceType(config.ecs.instanceType),
      machineImage: ecs.EcsOptimizedImage.amazonLinux2023(),
      role,
      securityGroup: props.securityGroup,
      userData,
      associatePublicIpAddress: true,
      requireImdsv2: true,
      blockDevices: [{
        deviceName: '/dev/xvda',
        volume: ec2.BlockDeviceVolume.ebs(30, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }),
      }],
    });

    const asg = new autoscaling.AutoScalingGroup(this, 'Asg', {
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      launchTemplate,
      minCapacity: 1,
      maxCapacity: 1,
    });

    this.capacityProvider = new ecs.AsgCapacityProvider(this, 'CapacityProvider', {
      autoScalingGroup: asg,
      // One fixed instance: nothing to scale, and the ASG may replace it freely if it becomes unhealthy.
      enableManagedScaling: false,
      enableManagedTerminationProtection: false,
    });
    this.cluster.addAsgCapacityProvider(this.capacityProvider);

    new ssm.StringParameter(this, 'ClusterNameParam', {
      parameterName: platformParameterName(config.envName, 'cluster-name'),
      stringValue: this.cluster.clusterName,
    });
    new ssm.StringParameter(this, 'PublicIpParam', {
      parameterName: platformParameterName(config.envName, 'public-ip'),
      stringValue: eip.ref,
    });

    new cdk.CfnOutput(this, 'PublicIp', {
      value: eip.ref,
      description: 'Public address of the ECS instance (GraphQL gateway)',
    });
    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
  }
}
