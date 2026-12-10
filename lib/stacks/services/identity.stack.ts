import * as cdk from 'aws-cdk-lib';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { serviceParameterName } from '../../config/environment-config';
import { PlatformService } from '../../constructs/service.construct';
import { ServiceStackProps } from './service-stack-props';

/**
 * insurance-identity-service: internal only, reachable from other containers as http://identity:8080.
 * Its task definition lives in insurance-identity-service/deploy/.
 */
export class IdentityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);
    const { config } = props;

    // Key that signs access tokens (Identity's Jwt:SigningKeyPem): an RSA private key in PEM form, at least
    // 2048 bits. Secrets Manager cannot generate one, so the secret starts as a random placeholder that Identity
    // refuses at startup: replace it once after the first deploy (DEPLOYMENT.md, "First deployment"). CDK does
    // not overwrite the value afterwards. Rotating it signs everyone out.
    const signingKey = new secretsmanager.Secret(this, 'JwtSigningKey', {
      secretName: `insurance/${config.envName}/identity/jwt-signing-key`,
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    new ssm.StringParameter(this, 'JwtSigningKeyArnParam', {
      parameterName: serviceParameterName(config.envName, 'identity', 'jwt-signing-key-secret-arn'),
      stringValue: signingKey.secretArn,
    });

    new PlatformService(this, 'Identity', {
      envName: config.envName,
      serviceName: 'identity',
      github: config.github,
      githubRepository: 'insurance-identity-service',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 8080,
      exposeInternally: true,
      readableSecrets: [props.databaseSecret!, signingKey],
    });
  }
}
