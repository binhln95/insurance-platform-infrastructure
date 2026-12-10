import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { EnvironmentConfig, githubMainBranchSubjects } from '../config/environment-config';

export interface GithubOidcStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

const INFRASTRUCTURE_REPOSITORY = 'insurance-platform-infrastructure';

/**
 * Lets GitHub Actions use AWS without long-lived keys. Holds the OIDC provider and the role this repository
 * runs `cdk deploy` with. Each service's deploy role lives in that service's stack (see PlatformService).
 */
export class GithubOidcStack extends cdk.Stack {
  readonly provider: iam.IOpenIdConnectProvider;

  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.provider = config.github.existingOidcProviderArn
      ? iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, 'GithubProvider', config.github.existingOidcProviderArn)
      : new iam.OpenIdConnectProvider(this, 'GithubProvider', {
        url: 'https://token.actions.githubusercontent.com',
        clientIds: ['sts.amazonaws.com'],
      });

    const deployRole = new iam.Role(this, 'CdkDeployRole', {
      roleName: `insurance-${config.envName}-cdk-deploy`,
      assumedBy: new iam.OpenIdConnectPrincipal(this.provider, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': githubMainBranchSubjects(config.github, INFRASTRUCTURE_REPOSITORY),
        },
      }),
      maxSessionDuration: cdk.Duration.hours(1),
    });
    // The CDK CLI does the work through the roles `cdk bootstrap` created; this role may only assume them.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['sts:AssumeRole'],
      resources: [`arn:aws:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`],
    }));
    new cdk.CfnOutput(this, 'CdkDeployRoleArn', { value: deployRole.roleArn });
  }
}
