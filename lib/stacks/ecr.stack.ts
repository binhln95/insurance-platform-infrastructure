import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Construct } from 'constructs';
import { EnvironmentConfig, SERVICES, ecrRepositoryName } from '../config/environment-config';

export interface EcrStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

/**
 * One ECR repository per service. Deployed first, on its own, so images can be pushed before the
 * ECS services that run them exist. Tags are immutable Git SHAs.
 */
export class EcrStack extends cdk.Stack {
  readonly repositories: Record<string, ecr.Repository> = {};

  constructor(scope: Construct, id: string, props: EcrStackProps) {
    super(scope, id, props);

    for (const service of SERVICES) {
      const repository = new ecr.Repository(this, `${service.name}Repository`, {
        repositoryName: ecrRepositoryName(service.name),
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        imageScanOnPush: true,
        // Images outlive the stack: deleting it by mistake must not delete what is running.
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        lifecycleRules: [{ description: 'Keep the 20 newest images', maxImageCount: 20 }],
      });
      this.repositories[service.name] = repository;
      new cdk.CfnOutput(this, `${service.name}RepositoryUri`, { value: repository.repositoryUri });
    }
  }
}
