import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { EnvironmentConfig, platformParameterName } from '../config/environment-config';

export interface DatabaseStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.IVpc;
  readonly securityGroup: ec2.ISecurityGroup;
}

/**
 * One shared RDS PostgreSQL server (cost). Each service owns its own logical database on it
 * ("identity", "customer", "product", "quotation"), created by that service's EF Core migrations; no service reads another's.
 */
export class DatabaseStack extends cdk.Stack {
  readonly instance: rds.DatabaseInstance;
  /** JSON secret with username, password, host, port (generated, never in the template). */
  readonly secret: cdk.aws_secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: DatabaseStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.instance = new rds.DatabaseInstance(this, 'Postgres', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: new ec2.InstanceType(config.database.instanceType),
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.securityGroup],
      publiclyAccessible: false,
      multiAz: false,
      allocatedStorage: config.database.allocatedStorageGiB,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      // Services put the password into an Npgsql connection string built in the container's shell
      // (see their deploy/service.yaml): leave out characters that would end a key=value pair or need quoting.
      credentials: rds.Credentials.fromGeneratedSecret('postgres', {
        secretName: `insurance/${config.envName}/rds/master`,
        excludeCharacters: ` %+~\`#$&*()|[]{}:;<>?!'/@"\\=,`,
      }),
      backupRetention: cdk.Duration.days(config.database.backupRetentionDays),
      deletionProtection: config.database.deletionProtection,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      cloudwatchLogsExports: ['postgresql'],
      cloudwatchLogsRetention: cdk.aws_logs.RetentionDays.ONE_WEEK,
    });
    this.secret = this.instance.secret!;

    // Read by the services' deploy/environments/<env>.yaml. The secret ARN is not secret; its value is,
    // and only the execution roles granted in the service stacks can read it.
    const publish = (name: string, value: string) =>
      new ssm.StringParameter(this, `Param-${name}`, {
        parameterName: platformParameterName(config.envName, `database/${name}`),
        stringValue: value,
      });
    publish('host', this.instance.dbInstanceEndpointAddress);
    publish('port', this.instance.dbInstanceEndpointPort);
    publish('secret-arn', this.secret.secretArn);

    new cdk.CfnOutput(this, 'Endpoint', { value: this.instance.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'SecretArn', { value: this.secret.secretArn });
  }
}
