import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/environment-config';

export interface NetworkStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

/**
 * VPC with no NAT Gateway (cost): public subnets for the ECS instance, isolated subnets for RDS.
 * The instance has a public IP, so it reaches ECR, CloudWatch and Secrets Manager over the internet.
 */
export class NetworkStack extends cdk.Stack {
  readonly vpc: ec2.IVpc;
  /** The ECS instance: gateway port from the internet, container-to-container traffic within itself. */
  readonly instanceSecurityGroup: ec2.SecurityGroup;
  /** The database: PostgreSQL from the ECS instance only. */
  readonly databaseSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { config } = props;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(config.vpcCidr),
      availabilityZones: config.availabilityZones,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    this.vpc = vpc;

    this.instanceSecurityGroup = new ec2.SecurityGroup(this, 'InstanceSg', {
      vpc,
      description: 'ECS instance: public gateway port; Service Connect traffic between its own containers',
      allowAllOutbound: true,
    });
    this.instanceSecurityGroup.addIngressRule(
      config.gateway.allowedIngress.startsWith('pl-')
        ? ec2.Peer.prefixList(config.gateway.allowedIngress)
        : ec2.Peer.ipv4(config.gateway.allowedIngress),
      ec2.Port.tcp(config.gateway.publicPort),
      'GraphQL gateway',
    );
    // Bridge mode + Service Connect: a client's proxy calls the server task on its dynamic host port,
    // through the instance's own address. Only members of this group can use it.
    this.instanceSecurityGroup.addIngressRule(
      this.instanceSecurityGroup,
      ec2.Port.tcpRange(1024, 65535),
      'Service Connect between tasks on the instance',
    );

    this.databaseSecurityGroup = new ec2.SecurityGroup(this, 'DatabaseSg', {
      vpc,
      description: 'RDS PostgreSQL: from the ECS instance only',
      allowAllOutbound: false,
    });
    this.databaseSecurityGroup.addIngressRule(this.instanceSecurityGroup, ec2.Port.tcp(5432), 'PostgreSQL from ECS');
  }
}
