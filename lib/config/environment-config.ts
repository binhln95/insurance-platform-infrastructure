/** Settings for one deployment environment (dev, prod, ...). No secrets here: they live in Secrets Manager. */
export interface EnvironmentConfig {
  /** Short name used in stack names, resource names and SSM paths, e.g. "dev". */
  readonly envName: string;
  readonly region: string;
  /** Fixed AZs, so `cdk synth` needs no AWS lookup (works offline and in CI). RDS needs at least two. */
  readonly availabilityZones: string[];
  readonly vpcCidr: string;

  readonly ecs: {
    /** The single EC2 instance that runs every container. */
    readonly instanceType: string;
  };

  readonly database: {
    readonly instanceType: string;
    readonly allocatedStorageGiB: number;
    readonly backupRetentionDays: number;
    /** true: the database cannot be deleted by `cdk destroy` or a stack change until this is turned off. */
    readonly deletionProtection: boolean;
  };

  readonly gateway: {
    /** Host port on the EC2 instance that serves the GraphQL endpoint to the internet. */
    readonly publicPort: number;
    /**
     * Who may reach publicPort on the instance: a CIDR (0.0.0.0/0, or x.x.x.x/32 while testing), or a managed
     * prefix list ID (pl-...). With CloudFront in front, use the region's CloudFront origin-facing prefix list
     * (com.amazonaws.global.cloudfront.origin-facing), so the plain-HTTP port is not reachable directly.
     */
    readonly allowedIngress: string;
    /**
     * Public HTTPS in front of the gateway (TLS ends there; it reaches the instance over plain HTTP):
     *   'apiGateway'  API Gateway HTTP API, https://<id>.execute-api.<region>.amazonaws.com. No streaming
     *                 (subscriptions, @defer), 29 s timeout, 10 MB payloads.
     *   'cloudFront'  CloudFront, https://<id>.cloudfront.net. Needs an account verified for CloudFront.
     *   'none'        plain HTTP on the instance's address only.
     */
    readonly https: 'apiGateway' | 'cloudFront' | 'none';
    /** apiGateway: steady-state requests per second and burst allowed, a cap on cost if the URL is abused. */
    readonly httpsThrottle: { readonly rateLimit: number; readonly burstLimit: number };
    /** Browser origin allowed by CORS (the frontend). */
    readonly frontendOrigin: string;
  };

  readonly github: {
    readonly owner: string;
    /**
     * Numeric IDs of the owner and of each repository that deploys with OIDC. The repositories use immutable
     * OIDC subjects (`repo:<owner>@<ownerId>/<repo>@<repoId>:...`), so trust policies need them; see
     * githubMainBranchSubjects. Find them with `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`.
     */
    readonly ownerId: number;
    readonly repositoryIds: Readonly<Record<string, number>>;
    /**
     * ARN of an existing GitHub OIDC provider in the account. An account can hold only one provider per URL:
     * leave it undefined to create it, or set it if another stack already created it.
     */
    readonly existingOidcProviderArn?: string;
  };
}

/** One deployable service, and the GitHub repository that builds its image. */
export interface ServiceDefinition {
  /** Short name: ECR repository insurance/<name>, Service Connect name, SSM path. */
  readonly name: 'identity' | 'customer' | 'product' | 'quotation' | 'gateway';
  readonly repository: string;
}

export const SERVICES: ServiceDefinition[] = [
  { name: 'identity', repository: 'insurance-identity-service' },
  { name: 'customer', repository: 'insurance-customer-service' },
  { name: 'product', repository: 'insurance-product-service' },
  { name: 'quotation', repository: 'insurance-quotation-service' },
  { name: 'gateway', repository: 'insurance-graphql-gateway' },
];

/** ECR repository name for a service. */
export const ecrRepositoryName = (service: string): string => `insurance/${service}`;

/*
 * SSM parameters are the contract between this repository and the service repositories: the infrastructure
 * writes them, a service's deploy reads them (as {{ssm:/insurance/...}} in deploy/environments/<env>.yaml,
 * and its roles and log group by convention).
 *
 *   /insurance/<env>/platform/<name>   shared: cluster, database host/port/secret
 *   /insurance/<env>/<service>/<name>  one service: execution-role-arn, task-role-arn, log-group, ...
 */
export const platformParameterName = (envName: string, name: string): string =>
  `/insurance/${envName}/platform/${name}`;

export const serviceParameterName = (envName: string, service: string, name: string): string =>
  `/insurance/${envName}/${service}/${name}`;

/**
 * OIDC `sub` values a repository's workflows on main present, for the trust policy of the role they assume.
 * Both formats: the legacy `repo:<owner>/<repo>:ref:...` and the immutable `repo:<owner>@<id>/<repo>@<id>:ref:...`
 * that GitHub issues when the repository uses immutable subjects. The immutable one carries exact IDs, so a
 * repository deleted and re-created under the same name does not match.
 */
export function githubMainBranchSubjects(github: EnvironmentConfig['github'], repository: string): string[] {
  const repositoryId = github.repositoryIds[repository];
  if (repositoryId === undefined) {
    throw new Error(`github.repositoryIds has no entry for ${repository}`);
  }
  return [
    `repo:${github.owner}/${repository}:ref:refs/heads/main`,
    `repo:${github.owner}@${github.ownerId}/${repository}@${repositoryId}:ref:refs/heads/main`,
  ];
}
