# Deployment guide: insurance-platform-infrastructure

This repository holds the AWS infrastructure of the Insurance Platform as an AWS CDK (TypeScript) app.
It does two jobs:

1. It builds the **shared platform**: network, database, ECS cluster, EC2 instance, ECR, and IAM.
2. It performs the **first deployment** of each service. It creates the service's ECS service with a placeholder
   container, plus the roles and log group the service needs.

After that, every service deploys new versions **from its own repository**, independently of the others.
Each service has its own `deploy/service.yaml`. See the deployment guide in each service repository.

The appendix contains the full source of every file this guide refers to.

---

## 1. Target architecture

All services run on **one EC2 instance**, each in its **own container** and its own ECS service.

```
Internet ──HTTPS──► API Gateway HTTP API (https://<id>.execute-api.<region>.amazonaws.com)
                         │ HTTP
Internet ──:80─────────► EC2 instance (Elastic IP, public subnet)
                  ┌────────────────────────────────────────────────┐
                  │ gateway   (Apollo Router, host port 80 → 4000) │  the only public service
                  │    │ ECS Service Connect                       │
                  │    ├──► identity:8080   (Identity.Api)         │  internal only
                  │    ├──► customer:8080   (CustomerService.Api)  │  internal only
                  │    ├──► product:8080    (ProductService.Api)   │  internal only ──► SNS insurance-dev-product-events
                  │    └──► quotation:8080  (QuotationService.Api) │  internal only ──► SNS insurance-dev-quotation-events
                  │                                                │      SQS insurance-dev-quotation-inbox ◄── product events
                  └──────────────┬─────────────────────────────────┘
                                 │ 5432, TLS
                  RDS PostgreSQL 16 (isolated subnets): databases "identity", "customer", "product", "quotation"
```

| Decision | Choice | Why |
|---|---|---|
| Compute | ECS on one EC2 `t3.medium`, Auto Scaling group of exactly 1 | Matches the architecture (ECS on EC2). 3 containers and 3 Service Connect proxies need about 2 GiB, so `t3.small` is too tight. |
| Network mode | `bridge` | `awsvpc` needs one network interface per task, and a small instance has too few. Tasks in `awsvpc` mode on EC2 also get no public IP, so they cannot pull images without a NAT Gateway. |
| Service-to-service | ECS **Service Connect** (Cloud Map HTTP namespace) | Gives stable names such as `http://identity:8080` in bridge mode, so the gateway needs no IP addresses or host ports. |
| Public entry | Gateway on **host port 80**, with an **Elastic IP** on the instance | No ALB, to save cost. The Elastic IP is re-attached at boot, so the address survives instance replacement. |
| HTTPS | **API Gateway HTTP API** in front of port 80 (`gateway.https`) | HTTPS without a domain or an ALB, about $1 per million requests. TLS ends there; everything behind it stays plain HTTP. CloudFront (`https: 'cloudFront'`) is ready in code, but the account must first be verified for CloudFront by AWS Support. |
| Database | One **RDS PostgreSQL 16** `db.t4g.micro`, with one logical database per service | Managed backups, and the data is separate from the instance. Each service owns its own database. |
| Egress | Public subnet and public IP, **no NAT Gateway** | Cost. RDS stays in isolated subnets. |
| Secrets | Secrets Manager (RDS master secret, Identity JWT key) | The values are never in templates, yaml files or GitHub. ECS injects them when the container starts. |
| CI auth | GitHub **OIDC** roles | No long-lived AWS keys. Each role trusts only the `main` branch of one repository. |

## 2. Who owns what

| | This repository (CDK) | Each service repository |
|---|---|---|
| VPC, security groups, RDS, ECS cluster, EC2 instance, ECR | ✔ | |
| ECS **service**: desired count, deployment settings, Service Connect name, public port | ✔ (created once) | |
| Execution role, task role, log group, secrets (e.g. Identity's JWT key) | ✔ | |
| GitHub OIDC deploy role of the service | ✔ | |
| ECS **task definition**: image, memory, entry point, environment, secrets | | ✔ `deploy/service.yaml` + `deploy/environments/<env>.yaml` |
| Building, pushing and rolling out a new version | | ✔ `.github/workflows/deploy.yml` |

### The contract: SSM parameters

The two sides meet only through SSM parameters. They are written here and read when a service deploys.

| Parameter | Value | Written by |
|---|---|---|
| `/insurance/<env>/platform/cluster-name` | ECS cluster name | Compute stack |
| `/insurance/<env>/platform/public-ip` | Elastic IP of the instance | Compute stack |
| `/insurance/<env>/platform/public-url` | Public HTTPS base URL of the gateway (append `/graphql`) | Gateway stack, when `gateway.https` is not `none` |
| `/insurance/<env>/platform/database/host` | RDS endpoint | Database stack |
| `/insurance/<env>/platform/database/port` | RDS port | Database stack |
| `/insurance/<env>/platform/database/secret-arn` | ARN of the RDS master secret (JSON: `username`, `password`, ...) | Database stack |
| `/insurance/<env>/<service>/execution-role-arn` | Role ECS uses to pull the image, write logs and read secrets | Service stack |
| `/insurance/<env>/<service>/task-role-arn` | Role the application runs as | Service stack |
| `/insurance/<env>/<service>/log-group` | `/insurance/<env>/<service>` | Service stack |
| `/insurance/<env>/identity/jwt-signing-key-secret-arn` | ARN of Identity's token signing key | Identity stack |

A service's `deploy/environments/<env>.yaml` references them as `{{ssm:/insurance/...}}`. The deploy script
resolves each reference when it deploys. Secret ARNs pass through it, but secret values never do.

## 3. Stacks

| Stack | Contents |
|---|---|
| `Insurance-dev-Ecr` | ECR repositories `insurance/identity`, `insurance/customer`, `insurance/product`, `insurance/quotation`, `insurance/gateway`: immutable tags, scan on push, keep 20 images |
| `Insurance-dev-GithubOidc` | GitHub OIDC provider; role `insurance-dev-cdk-deploy` for this repository |
| `Insurance-dev-Network` | VPC `10.20.0.0/16`, 2 AZs, public + isolated subnets, no NAT; security groups for the instance and the database |
| `Insurance-dev-Database` | RDS PostgreSQL 16 `db.t4g.micro`, 20 GiB gp3, encrypted, master secret `insurance/dev/rds/master` |
| `Insurance-dev-Compute` | ECS cluster `insurance-dev`, launch template (ECS-optimized AL2023, IMDSv2, 30 GiB gp3), Auto Scaling group of 1, capacity provider, Elastic IP, Service Connect namespace `insurance-dev.internal` |
| `Insurance-dev-Identity` | Identity's ECS service, roles, log group, deploy role, and its JWT signing key secret |
| `Insurance-dev-Customer` | Customer's ECS service, roles, log group, deploy role |
| `Insurance-dev-Product` | Product's ECS service, roles, log group, deploy role; SNS topic `insurance-dev-product-events` (publish granted to the task role, ARN in SSM `/insurance/dev/product/events-topic-arn`) |
| `Insurance-dev-Quotation` | Quotation's ECS service, roles, log group, deploy role; SNS topic `insurance-dev-quotation-events` (publish granted to the task role); SQS `insurance-dev-quotation-inbox` + DLQ `insurance-dev-quotation-inbox-dlq` (5 receives), subscribed to the product topic with an `eventType` filter and raw delivery (consume granted to the task role). It finds that topic through SSM `/insurance/dev/product/events-topic-arn`, resolved at deploy time, not through a stack reference: deploy `Insurance-dev-Product` first, and redeploy Quotation if the product topic changes. SSM `/insurance/dev/quotation/events-topic-arn` and `/insurance/dev/quotation/inbox-queue-url`. Set `consumeUnderwritingEvents` once an Underwriting stack publishes `/insurance/dev/underwriting/events-topic-arn` |
| `Insurance-dev-Gateway` | Gateway's ECS service (host port 80), roles, log group, deploy role; output `GraphqlEndpoint` |

Each service stack uses the `PlatformService` construct
([`lib/constructs/service.construct.ts`](#libconstructsserviceconstructts)), which creates:

- the **ECS service**, started with a placeholder `busybox` container. The placeholder answers on the
  service's port, so the infrastructure can be deployed and checked before any application image exists.
- **deployment settings**: circuit breaker with rollback, and ECS Exec enabled. A service with a fixed host
  port (the gateway) uses min 0 % / max 100 %. A service with a dynamic host port uses min 100 % / max 200 %,
  so it deploys with no downtime.
- **Service Connect**: internal services register `http://<name>:<port>`. The gateway is a client only.
- the **execution role** (ECR pull, log writes, read access to the granted secrets) and the **task role**.
- the **deploy role** `insurance-<env>-deploy-<service>`. It is trusted only by
  `repo:<owner>/<service-repo>:ref:refs/heads/main`. It may push to the service's ECR repository, register
  task definitions, update only this ECS service, pass only this service's two roles, and read
  `/insurance/<env>/*` parameters.
- the service's SSM parameters.

## 4. Repository layout

```
insurance-platform-infrastructure/
├── bin/insurance-platform.ts              # the CDK app: which stacks, in which environment
├── lib/
│   ├── config/
│   │   ├── environment-config.ts          # config types, service list, SSM naming
│   │   └── dev.config.ts                  # dev settings (region, instance type, ports, ...)
│   ├── constructs/
│   │   └── service.construct.ts           # PlatformService: ECS service + roles + deploy role
│   └── stacks/
│       ├── ecr.stack.ts
│       ├── github-oidc.stack.ts
│       ├── network.stack.ts
│       ├── database.stack.ts
│       ├── compute.stack.ts
│       ├── gateway.stack.ts
│       └── services/
│           ├── service-stack-props.ts
│           ├── identity.stack.ts
│           ├── customer.stack.ts
│           ├── product.stack.ts
│           └── quotation.stack.ts
├── scripts/deploy-service.sh              # deploys one service from its repository (CI and local)
├── .github/workflows/
│   ├── cdk-validate.yaml                  # tsc + cdk synth on every PR
│   ├── cdk-deploy.yaml                    # manual: deploy platform stacks
│   └── deploy-service.yml                 # reusable: called by every service's deploy.yml
├── cdk.json
├── package.json
├── tsconfig.json
└── .gitignore
```

## 5. Set up the repository

1. Create the files listed in the [appendix](#appendix-source-files).
2. Install the dependencies. This creates `package-lock.json`, which you should commit:
   ```bash
   npm install
   chmod +x scripts/deploy-service.sh
   ```
3. Check that the app compiles and synthesizes. This needs no AWS access, because the config fixes the
   Availability Zones:
   ```bash
   npm run build
   npx cdk synth --quiet
   ```

> `ts-node` does not work with TypeScript 7, so `cdk.json` runs the app with `tsx`.

## 6. First deployment

Requirements: AWS CLI v2 with administrator credentials for the target account (region `ap-southeast-1`),
and Node 20 or newer.

```bash
# Once per account and region
npx cdk bootstrap

# Platform and the three services (placeholder containers). CDK orders the stacks by their references.
npx cdk deploy --all
```

This takes about 15–20 minutes, mostly for RDS. When it finishes:

```bash
# The Elastic IP and the GraphQL URL
aws cloudformation describe-stacks --stack-name Insurance-dev-Gateway \
  --query "Stacks[0].Outputs" --output table

# The gateway placeholder answers on port 80
curl http://<PublicIp>/
# -> gateway: placeholder, deploy it from insurance-graphql-gateway

# All four services are running, each with 1 task
aws ecs describe-services --cluster insurance-dev --services identity customer product quotation gateway \
  --query "services[].[serviceName,runningCount,status]" --output table
```

Then put a real signing key in Identity's JWT secret, once. The stack creates it with a random placeholder,
because Secrets Manager cannot generate an RSA key, and Identity refuses to start until it holds an RSA
private key in PEM form. The key goes straight from `openssl` to the secret, never to a file or the terminal:

```bash
ARN=$(aws ssm get-parameter --name /insurance/dev/identity/jwt-signing-key-secret-arn --query Parameter.Value --output text)
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 \
  | aws secretsmanager put-secret-value --secret-id "$ARN" --secret-string file:///dev/stdin
# Check it without printing it: expect "RSA Private-Key: (2048 bit)"
aws secretsmanager get-secret-value --secret-id "$ARN" --query SecretString --output text \
  | openssl pkey -noout -text | head -1
```

Next, deploy the applications from their own repositories, in this order: **identity → customer → product → quotation → gateway**.
Each service repository has its own `DEPLOYMENT.md`. Identity goes first because Customer, Product and Quotation download
their signing keys from Identity, and the gateway routes to all of them.

## 7. CI/CD setup

### This repository

1. Deploy the OIDC stack from a workstation. The deploy role cannot update itself, so CI never deploys
   this stack:
   ```bash
   npx cdk deploy Insurance-dev-GithubOidc
   ```
   If the account already has a GitHub OIDC provider, set `github.existingOidcProviderArn` in
   `lib/config/dev.config.ts` first. An account can hold only one provider per URL.
2. Set the repository variable `AWS_ACCOUNT_ID` (Settings → Secrets and variables → Actions → Variables).
3. Workflows:
   - **CDK validate** runs `tsc` and `cdk synth` on every pull request and every push to `main`.
   - **CDK deploy** is manual. `stack=platform` deploys Ecr, Network, Database and Compute. You can also pick
     one stack.
   - **Deploy service** (`deploy-service.yml`) is a reusable workflow, and the service repositories call it.
     It must stay on `main`, and this repository must stay public. Otherwise give the service repositories
     access to it: Settings → Actions → General → Access.

### Service repositories

Each one needs only the repository variable `AWS_ACCOUNT_ID`, plus the files described in its own
`DEPLOYMENT.md`. Its deploy role already exists, because its service stack created it.

## 8. How a service deployment works

[`scripts/deploy-service.sh`](#scriptsdeploy-servicesh) is run by the reusable workflow, or by hand from a workstation:

1. Deep-merge `deploy/service.yaml` with `deploy/environments/<env>.yaml`. Maps merge, and other values are
   replaced by the environment file.
2. Refuse a dirty working tree. The image tag is the commit SHA (12 characters), and ECR tags are immutable.
3. Render the ECS task definition:
   - family `insurance-<env>-<service>`, so revisions continue from the placeholder;
   - bridge network mode;
   - the port mapping is always named `http`, because Service Connect finds the port by that name;
   - roles and the log group come from the service's SSM parameters.
4. Replace each `{{ssm:...}}` with its SSM value. A missing parameter stops the deploy before anything is built.
5. Build the image for `linux/amd64` and push it to ECR. This is skipped if the tag already exists.
6. Register the task definition, update the ECS service, and wait until it is stable (up to 10 minutes).
7. Fail if the circuit breaker rolled back. A rollback leaves the service stable but on the previous revision,
   so the script checks which revision is primary.

Useful while working on a service:

```bash
# Print the task definition a service would deploy (no build, no AWS changes; needs jq and yq v4)
RENDER_ONLY=1 scripts/deploy-service.sh ../insurance-customer-service dev

# Deploy a service from a workstation (needs Docker running, jq, yq v4: brew install yq)
scripts/deploy-service.sh ../insurance-customer-service dev
```

## 9. Changing things later

| Change | Where | How |
|---|---|---|
| A service's image, memory, environment or secrets | The service's `deploy/` | Push to `main` |
| Instance type, database size, network | This repository | `npx cdk deploy <stack>`, or **CDK deploy** `stack=platform` |
| A service's ECS service settings (desired count, Service Connect, public port) | The service stack here | `npx cdk deploy Insurance-dev-<Service>`, **then redeploy the service from its repository** (see the warning below) |
| A new secret for a service | Here | Create it in the service stack, add it to `readableSecrets`, publish its ARN to SSM, then reference it in the service's environment yaml |
| A new service | Here, then in the new repository | Add it to `SERVICES` in `environment-config.ts`, add a stack that uses `PlatformService`, and deploy it. Then give the repository a `deploy/` folder and a `deploy.yml` |
| A new subgraph behind the gateway | Gateway repository | See the gateway's `DEPLOYMENT.md` |

> ⚠️ **Service stacks and the placeholder.** CloudFormation does not know about the task definition
> revisions that a service deploys. If you change the `Ec2Service` of a service stack and deploy that stack,
> CloudFormation sets the service back to the placeholder task definition. Deploy the service from its
> repository right after. Stacks whose ECS service did not change are not affected.

The gateway port appears in two places, and both must match. One is `gateway.publicPort` in
`lib/config/dev.config.ts`, which is the port the security group opens. The other is `container.hostPort`
in the gateway's `deploy/environments/dev.yaml`.

## 10. Operating

```bash
# Logs of a service (application and Service Connect proxy)
aws logs tail /insurance/dev/identity --follow

# Shell in a running container (ECS Exec)
TASK=$(aws ecs list-tasks --cluster insurance-dev --service-name identity --query 'taskArns[0]' --output text)
aws ecs execute-command --cluster insurance-dev --task "$TASK" --container identity --interactive --command sh

# Shell on the instance (Session Manager; no SSH port is open)
aws ssm start-session --target <instance-id>

# Read the RDS master password (for psql through ECS Exec or Session Manager)
aws secretsmanager get-secret-value --secret-id insurance/dev/rds/master --query SecretString --output text
```

### Troubleshooting

| Symptom | Likely cause |
|---|---|
| Service stack fails: `ParameterNotFound` while a service deploys | The service's stack is not deployed, or the environment yaml references a parameter that does not exist |
| Task stops with `ResourceInitializationError: unable to pull secrets` | The secret is not in the service's `readableSecrets` |
| Task stops with `CannotPullContainerError` | The image was built for arm64. The script builds `linux/amd64`, so check any manual build |
| Identity exits at startup: `No supported key formats were found` | Its JWT secret does not hold an RSA PEM key (the placeholder), or the environment variable is not `Jwt__SigningKeyPem`. See "First deployment" |
| Deploy fails: "the service runs ...:N (COMPLETED)" | The new revision kept crashing and the circuit breaker rolled back. Read the logs |
| Gateway errors `error sending request ... identity:8080` | Identity is not running, or its Service Connect name changed |
| `curl http://<ip>/` times out | Check `gateway.allowedIngress` and whether the gateway task is running |
| HTTPS URL answers `503 Service Unavailable` | API Gateway cannot reach the instance: same checks as above. `429` means `gateway.httpsThrottle` was hit |

## 11. Known limitations (dev)

- **Single instance.** A gateway deployment stops the old task before it starts the new one, because both
  need port 80. Expect a few seconds of downtime. Identity and Customer deploy without downtime.
- **HTTPS through API Gateway only.** Port 80 on the instance stays open to the internet, because API Gateway
  calls from AWS addresses that are not published as a prefix list: plain HTTP still works there. API Gateway
  does not stream, so subscriptions and `@defer` do not work through it, and it waits at most 29 s.
  With `https: 'cloudFront'` (account verified), set `allowedIngress` to the CloudFront prefix list to close it.
- **Migrations at startup.** Services apply EF Core migrations when they start. Move this to a one-off task
  before running more than one copy of a service.
- **One shared database server and master user.** Each service has its own database, but the server and the
  user are shared. Create a user per service when you harden the setup.

## 12. Cost (ap-southeast-1, on-demand, approximate)

| Item | Monthly |
|---|---|
| EC2 `t3.medium` + 30 GiB gp3 | ≈ $41 |
| RDS `db.t4g.micro` + 20 GiB gp3 | ≈ $20 |
| Elastic IP (public IPv4) | ≈ $4 |
| CloudWatch Logs, Secrets Manager, ECR | a few dollars |
| API Gateway HTTP API | ≈ $1 per million requests: cents in dev |

There is no NAT Gateway and no ALB. Set an AWS Budget. `npx cdk destroy --all` removes everything
except the ECR repositories (kept on purpose) and a final RDS snapshot.

---

## Appendix: source files

### `package.json`

```json
{
  "name": "insurance-platform-infrastructure",
  "version": "0.1.0",
  "private": true,
  "bin": {
    "insurance-platform": "bin/insurance-platform.js"
  },
  "scripts": {
    "build": "tsc --noEmit",
    "synth": "cdk synth --quiet",
    "diff": "cdk diff",
    "deploy": "cdk deploy",
    "cdk": "cdk"
  },
  "engines": {
    "node": ">=20"
  },
  "dependencies": {
    "aws-cdk-lib": "^2.278.0",
    "constructs": "^10.8.1"
  },
  "devDependencies": {
    "@types/node": "^26.6.12",
    "aws-cdk": "^2.1149.0",
    "tsx": "^4.23.15",
    "typescript": "^7.0.2"
  }
}
```

### `cdk.json`

```json
{
  "app": "npx tsx bin/insurance-platform.ts",
  "watch": {
    "include": ["**"],
    "exclude": ["README.md", "cdk*.json", "**/*.d.ts", "**/*.js", "tsconfig.json", "package*.json", "node_modules", "test"]
  },
  "context": {
    "@aws-cdk/core:defaultCrossStackReferences": "strong",
    "@aws-cdk/aws-iam:minimizePolicies": true,
    "@aws-cdk/core:target-partitions": ["aws"],
    "@aws-cdk/aws-ecs:arnFormatIncludesClusterName": true,
    "@aws-cdk/aws-ecs:disableExplicitDeploymentControllerForCircuitBreaker": true,
    "@aws-cdk/aws-ecs:removeDefaultDeploymentAlarm": true,
    "@aws-cdk/aws-ecs:enableImdsBlockingDeprecatedFeature": false,
    "@aws-cdk/aws-ecs:reduceEc2FargateCloudWatchPermissions": true,
    "@aws-cdk/aws-ec2:restrictDefaultSecurityGroup": true,
    "@aws-cdk/aws-ec2:launchTemplateDefaultUserData": true,
    "@aws-cdk/aws-autoscaling:generateLaunchTemplateInsteadOfLaunchConfig": true,
    "@aws-cdk/aws-rds:databaseProxyUniqueResourceName": true,
    "@aws-cdk/aws-rds:auroraClusterChangeScopeOfInstanceParameterGroupWithEachParameters": true
  }
}
```

### `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "commonjs",
    "lib": ["es2022"],
    "declaration": true,
    "strict": true,
    "noImplicitAny": true,
    "strictNullChecks": true,
    "noImplicitThis": true,
    "alwaysStrict": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": false,
    "inlineSourceMap": true,
    "inlineSources": true,
    "experimentalDecorators": true,
    "strictPropertyInitialization": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "exclude": ["node_modules", "cdk.out"]
}
```

### `.gitignore`

```
*.js
!jest.config.js
*.d.ts
node_modules/
cdk.out/
.cdk.staging/
.DS_Store
.env
```

### `bin/insurance-platform.ts`

```ts
#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { devConfig } from '../lib/config/dev.config';
import { EnvironmentConfig } from '../lib/config/environment-config';
import { ComputeStack } from '../lib/stacks/compute.stack';
import { DatabaseStack } from '../lib/stacks/database.stack';
import { EcrStack } from '../lib/stacks/ecr.stack';
import { GatewayStack } from '../lib/stacks/gateway.stack';
import { GithubOidcStack } from '../lib/stacks/github-oidc.stack';
import { NetworkStack } from '../lib/stacks/network.stack';
import { CustomerStack } from '../lib/stacks/services/customer.stack';
import { IdentityStack } from '../lib/stacks/services/identity.stack';

const configs: Record<string, EnvironmentConfig> = { dev: devConfig };

const app = new cdk.App();
const envName: string = app.node.tryGetContext('env') ?? 'dev';
const config = configs[envName];
if (!config) {
  throw new Error(`Unknown env "${envName}". Known: ${Object.keys(configs).join(', ')}`);
}

const env: cdk.Environment = { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region };
const stack = (name: string) => `Insurance-${config.envName}-${name}`;

// --- Platform: shared by every service, changed only from this repository ----------------------------
new EcrStack(app, stack('Ecr'), { env, config });
const github = new GithubOidcStack(app, stack('GithubOidc'), { env, config });
const network = new NetworkStack(app, stack('Network'), { env, config });
const database = new DatabaseStack(app, stack('Database'), {
  env, config, vpc: network.vpc, securityGroup: network.databaseSecurityGroup,
});
const compute = new ComputeStack(app, stack('Compute'), {
  env, config, vpc: network.vpc, securityGroup: network.instanceSecurityGroup,
});

// --- Services: created here once (placeholder container, roles, deploy role) ---------------------------
// After that, each service repository deploys its own task definition from deploy/service.yaml.
const platform = {
  env,
  config,
  cluster: compute.cluster,
  capacityProvider: compute.capacityProvider,
  namespace: compute.namespace,
  githubProvider: github.provider,
};
new IdentityStack(app, stack('Identity'), { ...platform, databaseSecret: database.secret });
new CustomerStack(app, stack('Customer'), { ...platform, databaseSecret: database.secret });
new GatewayStack(app, stack('Gateway'), { ...platform, publicIp: compute.publicIp });

cdk.Tags.of(app).add('project', 'insurance-platform');
cdk.Tags.of(app).add('environment', config.envName);
```

### `lib/config/environment-config.ts`

```ts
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
  readonly name: 'identity' | 'customer' | 'gateway';
  readonly repository: string;
}

export const SERVICES: ServiceDefinition[] = [
  { name: 'identity', repository: 'insurance-identity-service' },
  { name: 'customer', repository: 'insurance-customer-service' },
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
```

### `lib/config/dev.config.ts`

```ts
import { EnvironmentConfig } from './environment-config';

export const devConfig: EnvironmentConfig = {
  envName: 'dev',
  region: 'ap-southeast-1',
  availabilityZones: ['ap-southeast-1a', 'ap-southeast-1b'],
  vpcCidr: '10.20.0.0/16',

  ecs: {
    // Router + Identity + Customer + one Service Connect proxy per task. t3.small (2 GiB) is too tight
    // for that plus a rolling deployment; measure real usage before going smaller.
    instanceType: 't3.medium',
  },

  database: {
    instanceType: 't4g.micro',
    allocatedStorageGiB: 20,
    backupRetentionDays: 1,
    deletionProtection: false,
  },

  gateway: {
    publicPort: 80,
    // API Gateway calls from AWS addresses that change, so the port stays open. With https: 'cloudFront', set
    // this to 'pl-31a34658' (CloudFront origin-facing prefix list, ap-southeast-1) to close it to direct calls.
    allowedIngress: '0.0.0.0/0',
    // CloudFront would be the better edge, but the account is not yet verified for it (AWS Support case).
    https: 'apiGateway',
    httpsThrottle: { rateLimit: 50, burstLimit: 100 },
    frontendOrigin: 'http://localhost:3000',
  },

  github: {
    owner: 'binhln95',
    ownerId: 24991271,
    repositoryIds: {
      'insurance-platform-infrastructure': 1482264191,
      'insurance-identity-service': 1482324064,
      'insurance-customer-service': 1482281669,
      'insurance-graphql-gateway': 1482324390,
    },
    // The account already has this provider (created by another stack): reuse it.
    existingOidcProviderArn: 'arn:aws:iam::925126087404:oidc-provider/token.actions.githubusercontent.com',
  },
};
```

### `lib/constructs/service.construct.ts`

```ts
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

    // Used by the application itself. Add the AWS permissions it needs (SNS, SQS, ...) here.
    const taskRole = new iam.Role(this, 'TaskRole', {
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
```

### `lib/stacks/ecr.stack.ts`

```ts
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
```

### `lib/stacks/github-oidc.stack.ts`

```ts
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
```

### `lib/stacks/network.stack.ts`

```ts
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
```

### `lib/stacks/database.stack.ts`

```ts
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
 * ("identity", "customer"), created by that service's EF Core migrations; no service reads another's.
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
```

### `lib/stacks/compute.stack.ts`

```ts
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
 * ECS cluster backed by exactly one EC2 instance. Every service (gateway, identity, customer) runs as its own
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
```

### `lib/stacks/gateway.stack.ts`

```ts
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUrlIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { platformParameterName } from '../config/environment-config';
import { PlatformService } from '../constructs/service.construct';
import { ServiceStackProps } from './services/service-stack-props';

export interface GatewayStackProps extends ServiceStackProps {
  /** Public address of the ECS instance, for the endpoint output and the CloudFront origin. */
  readonly publicIp: string;
}

/**
 * insurance-graphql-gateway (Apollo Router): the only service published to the internet, on the instance's
 * public port. It is a Service Connect client of identity and customer; where it routes each subgraph is
 * set in insurance-graphql-gateway/deploy/environments/<env>.yaml.
 *
 * With gateway.https, API Gateway or CloudFront serves it over HTTPS:
 *
 *   browser ──HTTPS──► https://<id>.execute-api.<region>.amazonaws.com ──HTTP──► instance:publicPort ──► gateway
 *                  (or https://<id>.cloudfront.net)
 *
 * Only the edge is TLS: CloudFront reaches the instance over plain HTTP, and the services behind the gateway
 * keep plain HTTP inside the VPC (Service Connect).
 */
export class GatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);
    const { config } = props;

    new PlatformService(this, 'Gateway', {
      envName: config.envName,
      serviceName: 'gateway',
      github: config.github,
      githubRepository: 'insurance-graphql-gateway',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 4000,
      hostPort: config.gateway.publicPort,
      exposeInternally: false, // nothing inside calls the gateway
    });

    const portSuffix = config.gateway.publicPort === 80 ? '' : `:${config.gateway.publicPort}`;
    new cdk.CfnOutput(this, 'GraphqlEndpoint', { value: `http://${props.publicIp}${portSuffix}/graphql` });

    // The edge reaches the instance by the Elastic IP's public EC2 name, ec2-a-b-c-d.<region>.compute.amazonaws.com
    // (CloudFront origins must be DNS names, not IPs).
    const originDomain = cdk.Fn.join('', [
      'ec2-', cdk.Fn.join('-', cdk.Fn.split('.', props.publicIp)), `.${this.region}.compute.amazonaws.com`,
    ]);
    const originBase = `http://${originDomain}${portSuffix}`;

    let httpsUrl: string | undefined;
    if (config.gateway.https === 'apiGateway') {
      httpsUrl = this.addApiGateway(props, originBase);
    } else if (config.gateway.https === 'cloudFront') {
      httpsUrl = this.addCloudFront(props, originDomain);
    }
    if (httpsUrl) {
      new ssm.StringParameter(this, 'PublicUrlParam', {
        parameterName: platformParameterName(config.envName, 'public-url'),
        description: 'Public HTTPS base URL of the GraphQL gateway',
        stringValue: httpsUrl,
      });
      new cdk.CfnOutput(this, 'GraphqlHttpsEndpoint', { value: `${httpsUrl}/graphql` });
    }
  }

  /** HTTP API passing every path and method through to the router. Returns its base URL. */
  private addApiGateway(props: GatewayStackProps, originBase: string): string {
    const { config } = props;
    const api = new apigwv2.HttpApi(this, 'HttpsApi', {
      apiName: `insurance-${config.envName}-gateway`,
      description: 'Public HTTPS entry of the GraphQL gateway',
      // No corsPreflight: OPTIONS goes through, and the router answers CORS itself (cors in router.yaml).
      createDefaultStage: false,
    });
    // Headers (Authorization, Origin, x-correlation-id, ...), query string and body pass through unchanged.
    api.addRoutes({
      path: '/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: new HttpUrlIntegration('Router', `${originBase}/{proxy}`, {
        method: apigwv2.HttpMethod.ANY,
        timeout: cdk.Duration.seconds(29), // the maximum; the router's own limit is 30 s (traffic_shaping.router.timeout)
      }),
    });
    new apigwv2.HttpStage(this, 'HttpsApiStage', {
      httpApi: api,
      stageName: '$default',
      autoDeploy: true,
      throttle: config.gateway.httpsThrottle,
    });
    return `https://${api.apiId}.execute-api.${this.region}.amazonaws.com`;
  }

  /** CloudFront distribution in front of the router. Returns its base URL. */
  private addCloudFront(props: GatewayStackProps, originDomain: string): string {
    const { config } = props;

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `insurance-${config.envName} GraphQL gateway`,
      // 200 includes the Asian edge locations; 100 would serve Asia from North America and Europe.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: new origins.HttpOrigin(originDomain, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          httpPort: config.gateway.publicPort,
          // Matches the router's own timeout (traffic_shaping.router.timeout in router.yaml).
          readTimeout: cdk.Duration.seconds(30),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL, // POST /graphql, OPTIONS preflight
        // GraphQL answers depend on the body and the caller's token: never cache, forward every header
        // (Authorization, Origin for CORS, x-correlation-id, ...), query string and cookie.
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        compress: true,
      },
    });

    return `https://${distribution.distributionDomainName}`;
  }
}
```

### `lib/stacks/services/service-stack-props.ts`

```ts
import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { EnvironmentConfig } from '../../config/environment-config';

/** What every service stack gets from the platform stacks. */
export interface ServiceStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly cluster: ecs.ICluster;
  readonly capacityProvider: ecs.AsgCapacityProvider;
  readonly namespace: servicediscovery.INamespace;
  readonly githubProvider: iam.IOpenIdConnectProvider;
  /** Shared RDS master secret; only for services that own a database. */
  readonly databaseSecret?: secretsmanager.ISecret;
}
```

### `lib/stacks/services/identity.stack.ts`

```ts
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
```

### `lib/stacks/services/customer.stack.ts`

```ts
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { PlatformService } from '../../constructs/service.construct';
import { ServiceStackProps } from './service-stack-props';

/**
 * insurance-customer-service: internal only, reachable from other containers as http://customer:8080.
 * Its task definition lives in insurance-customer-service/deploy/.
 */
export class CustomerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);
    const { config } = props;

    new PlatformService(this, 'Customer', {
      envName: config.envName,
      serviceName: 'customer',
      github: config.github,
      githubRepository: 'insurance-customer-service',
      githubProvider: props.githubProvider,
      cluster: props.cluster,
      capacityProvider: props.capacityProvider,
      namespace: props.namespace,
      containerPort: 8080,
      exposeInternally: true,
      readableSecrets: [props.databaseSecret!],
    });
  }
}
```

### `scripts/deploy-service.sh`

```bash
#!/usr/bin/env bash
# Deploy one service from its own repository: build and push its image, render its task definition from
# deploy/service.yaml + deploy/environments/<env>.yaml, register it, and update the service's ECS service.
#
#   scripts/deploy-service.sh <path-to-service-repo> [env]
#
# Used by the reusable workflow .github/workflows/deploy-service.yml, and from a workstation for a manual
# deploy. Needs: aws (CLI v2), docker, jq, yq v4 (https://github.com/mikefarah/yq; `brew install yq`).
#
# The ECS service, its roles and its log group must already exist: they are created by this repository's
# Insurance-<env>-<Service> stack. Their names are read from SSM (/insurance/<env>/<service>/...).
#
# deploy/environments/<env>.yaml may reference any SSM parameter as {{ssm:/insurance/...}}; it is resolved
# here, at deploy time. Secret *values* never pass through this script: only secret ARNs, which ECS uses to
# inject the values when the container starts.
set -euo pipefail

REPO_DIR="$(cd "${1:?usage: $0 <path-to-service-repo> [env]}" && pwd)"
ENV_NAME="${2:-dev}"
SERVICE_FILE="$REPO_DIR/deploy/service.yaml"
ENV_FILE="$REPO_DIR/deploy/environments/$ENV_NAME.yaml"

for tool in aws docker jq yq; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
[[ -f "$SERVICE_FILE" ]] || { echo "not found: $SERVICE_FILE" >&2; exit 1; }
[[ -f "$ENV_FILE" ]] || { echo "not found: $ENV_FILE" >&2; exit 1; }

# One document: the environment file is deep-merged over service.yaml (maps merge, other values replace).
CONFIG="$(yq -o=json eval-all '. as $doc ireduce ({}; . * $doc)' "$SERVICE_FILE" "$ENV_FILE")"
cfg() { jq -r "$1 // empty" <<<"$CONFIG"; }

SERVICE="$(cfg .service.name)"
CLUSTER="$(cfg .ecs.cluster)"
ECS_SERVICE="$(cfg .ecs.service)"
ECR_REPOSITORY="$(cfg .ecs.ecrRepository)"
REGION="$(cfg .region)"
: "${SERVICE:?service.name missing}" "${CLUSTER:?ecs.cluster missing}" "${ECS_SERVICE:?ecs.service missing}"
: "${ECR_REPOSITORY:?ecs.ecrRepository missing}" "${REGION:?region missing}"
export AWS_REGION="$REGION"

# --- 1. Image tag -------------------------------------------------------------------------------------
# Tag = commit SHA. ECR tags are immutable, so a dirty working tree would publish an untraceable image.
if [[ -z "${RENDER_ONLY:-}" && -n "$(git -C "$REPO_DIR" status --porcelain)" ]]; then
  echo "$REPO_DIR has uncommitted changes; commit them first (the image tag is the commit SHA)." >&2
  exit 1
fi
TAG="$(git -C "$REPO_DIR" rev-parse --short=12 HEAD)"
ACCOUNT="${ACCOUNT:-$(aws sts get-caller-identity --query Account --output text)}"
REGISTRY="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
IMAGE="$REGISTRY/$ECR_REPOSITORY:$TAG"

# --- 2. Task definition --------------------------------------------------------------------------------
PARAMS="/insurance/$ENV_NAME/$SERVICE"
TASK_DEF="$(jq \
  --arg env "$ENV_NAME" --arg image "$IMAGE" --arg region "$REGION" --arg params "$PARAMS" '
  .service as $s | .container as $c |
  {
    family: "insurance-\($env)-\($s.name)",
    networkMode: "bridge",
    requiresCompatibilities: ["EC2"],
    executionRoleArn: "{{ssm:\($params)/execution-role-arn}}",
    taskRoleArn: "{{ssm:\($params)/task-role-arn}}",
    containerDefinitions: [
      {
        name: $s.name,
        image: $image,
        essential: true,
        memoryReservation: $c.memoryReservationMiB,
        memory: $c.memoryLimitMiB,
        entryPoint: $c.entryPoint,
        command: $c.command,
        # Service Connect finds the port by this name: keep it "http".
        portMappings: [{
          name: "http",
          containerPort: $c.port,
          hostPort: ($c.hostPort // 0),
          protocol: "tcp",
          appProtocol: "http"
        }],
        environment: (($c.environment // {}) | to_entries | map({name: .key, value: (.value | tostring)})),
        secrets: (($c.secrets // {}) | to_entries | map({name: .key, valueFrom: .value})),
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": "{{ssm:\($params)/log-group}}",
            "awslogs-region": $region,
            "awslogs-stream-prefix": $s.name
          }
        }
      } | with_entries(select(.value != null))
    ]
  }' <<<"$CONFIG")"

# RENDER_ONLY=1: print the task definition, placeholders unresolved, and stop (no AWS changes, no build).
if [[ -n "${RENDER_ONLY:-}" ]]; then
  echo "$TASK_DEF"
  exit 0
fi

# Resolve every {{ssm:<name>}} placeholder; a missing parameter stops the deploy before anything is built.
SSM_NAMES="$(grep -o '{{ssm:[^}]*}}' <<<"$TASK_DEF" | sed 's/^{{ssm://; s/}}$//' | sort -u || true)"
SSM_VALUES='{}'
for name in $SSM_NAMES; do
  value="$(aws ssm get-parameter --name "$name" --query Parameter.Value --output text)"
  SSM_VALUES="$(jq --arg k "$name" --arg v "$value" '. + {($k): $v}' <<<"$SSM_VALUES")"
done
TASK_DEF="$(jq --argjson m "$SSM_VALUES" '
  walk(if type == "string" then gsub("\\{\\{ssm:(?<n>[^}]+)\\}\\}"; $m[.n]) else . end)' <<<"$TASK_DEF")"

# --- 3. Image -----------------------------------------------------------------------------------------
if aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids "imageTag=$TAG" >/dev/null 2>&1; then
  echo "==> $IMAGE already in ECR; not rebuilding"
else
  echo "==> Building $IMAGE"
  aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
  # The ECS instance is x86_64: build for it even on an Apple Silicon Mac.
  docker build --platform linux/amd64 -t "$IMAGE" "$REPO_DIR"
  docker push "$IMAGE"
fi

TASK_DEF_FILE="$(mktemp)"
trap 'rm -f "$TASK_DEF_FILE"' EXIT
echo "$TASK_DEF" >"$TASK_DEF_FILE"

echo "==> Registering task definition insurance-$ENV_NAME-$SERVICE"
TASK_DEF_ARN="$(aws ecs register-task-definition --cli-input-json "file://$TASK_DEF_FILE" \
  --query taskDefinition.taskDefinitionArn --output text)"
echo "    $TASK_DEF_ARN"

# --- 4. Rollout -------------------------------------------------------------------------------------
echo "==> Updating ECS service $CLUSTER/$ECS_SERVICE"
aws ecs update-service --cluster "$CLUSTER" --service "$ECS_SERVICE" --task-definition "$TASK_DEF_ARN" >/dev/null

# Wait on the deployment's rolloutState, not `aws ecs wait services-stable`: that waiter only compares
# task counts, so it returns as soon as the new task runs (at once when the old task was stopped first,
# as for a fixed host port), while ECS still reports the rollout IN_PROGRESS.
# The deployment circuit breaker rolls back a revision that keeps failing: the PRIMARY deployment then
# runs the previous revision, which counts as a failure here.
WAIT_SECONDS=${WAIT_SECONDS:-900}
echo "==> Waiting for the rollout to complete (up to $((WAIT_SECONDS / 60)) minutes)"
deadline=$((SECONDS + WAIT_SECONDS))
while :; do
  read -r RUNNING_TASK_DEF ROLLOUT < <(aws ecs describe-services --cluster "$CLUSTER" --services "$ECS_SERVICE" \
    --query 'services[0].deployments[?status==`PRIMARY`] | [0].[taskDefinition, rolloutState]' --output text)
  [[ "$RUNNING_TASK_DEF" != "$TASK_DEF_ARN" || "$ROLLOUT" == "COMPLETED" || "$ROLLOUT" == "FAILED" ]] && break
  (( SECONDS >= deadline )) && break
  sleep 15
done

if [[ "$RUNNING_TASK_DEF" != "$TASK_DEF_ARN" || "$ROLLOUT" != "COMPLETED" ]]; then
  echo "Deployment failed: the service runs $RUNNING_TASK_DEF ($ROLLOUT)." >&2
  echo "Logs: aws logs tail /insurance/$ENV_NAME/$SERVICE --since 15m" >&2
  exit 1
fi
echo "==> $SERVICE is running $IMAGE"
```

### `.github/workflows/cdk-validate.yaml`

```yaml
name: CDK validate

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

concurrency:
  group: cdk-validate-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  synth:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm

      - run: npm ci
      - run: npm run build
      # No AWS credentials needed: the config fixes the AZs, so synth makes no lookups.
      - run: npx cdk synth --quiet
```

### `.github/workflows/cdk-deploy.yaml`

```yaml
name: CDK deploy

# Deploys the platform (shared infrastructure) from this repository. Run by hand.
#
# Service stacks (Identity, Customer, Gateway) are for the first deployment of a service: they create its
# ECS service with a placeholder container. After that the service deploys itself from its repository.
# Redeploying a service stack with a change to its ECS service puts the placeholder back: deploy the
# service again from its repository afterwards.
on:
  workflow_dispatch:
    inputs:
      stack:
        description: Stack to deploy (without the Insurance-<env>- prefix)
        type: choice
        options: [platform, Ecr, Network, Database, Compute, Identity, Customer, Gateway]
        default: platform
      env:
        description: Environment
        type: choice
        options: [dev]
        default: dev

# Never two deployments of the same environment at once; a queued one waits instead of cancelling.
concurrency:
  group: cdk-deploy-${{ inputs.env }}
  cancel-in-progress: false

permissions:
  contents: read
  id-token: write # GitHub OIDC -> AWS

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm

      - run: npm ci

      # Role created by the GithubOidc stack (insurance-<env>-cdk-deploy). Set AWS_ACCOUNT_ID as a repository variable.
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::${{ vars.AWS_ACCOUNT_ID }}:role/insurance-${{ inputs.env }}-cdk-deploy
          aws-region: ap-southeast-1

      - name: Deploy
        env:
          STACK: ${{ inputs.stack }}
          ENV_NAME: ${{ inputs.env }}
        run: |
          if [ "$STACK" = "platform" ]; then
            # GithubOidc is left out: it holds the role this job runs as; deploy it from a workstation.
            TARGETS="Insurance-$ENV_NAME-Ecr Insurance-$ENV_NAME-Network Insurance-$ENV_NAME-Database Insurance-$ENV_NAME-Compute"
          else
            TARGETS="Insurance-$ENV_NAME-$STACK"
          fi
          npx cdk deploy $TARGETS --exclusively -c env="$ENV_NAME" --require-approval never
```

### `.github/workflows/deploy-service.yml`

```yaml
name: Deploy service

# Reusable workflow: each service repository calls it from its own .github/workflows/deploy.yml.
# It deploys the caller's deploy/service.yaml (+ deploy/environments/<env>.yaml) with
# scripts/deploy-service.sh from this repository, so every service deploys the same way.
#
#   jobs:
#     deploy:
#       uses: <owner>/insurance-platform-infrastructure/.github/workflows/deploy-service.yml@main
#       with:
#         environment: dev
#         aws-account-id: ${{ vars.AWS_ACCOUNT_ID }}
#       permissions:
#         contents: read
#         id-token: write
#
# The caller passes its repository variable AWS_ACCOUNT_ID. It deploys with the role
# insurance-<env>-deploy-<service>, created by the service's stack, which only trusts that repository's main.
on:
  workflow_call:
    inputs:
      environment:
        description: Environment (deploy/environments/<environment>.yaml)
        type: string
        default: dev
      aws-account-id:
        type: string
        required: true
      ref:
        description: "Commit of the service repository to deploy (default: the triggering commit)"
        type: string
        default: ''

permissions:
  contents: read
  id-token: write

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    # One deployment per service and environment at a time; a newer one waits instead of cancelling.
    concurrency:
      group: deploy-${{ github.repository }}-${{ inputs.environment }}
      cancel-in-progress: false
    steps:
      - name: Checkout service
        uses: actions/checkout@v4
        with:
          ref: ${{ inputs.ref || github.sha }}

      - name: Checkout platform scripts
        uses: actions/checkout@v4
        with:
          repository: ${{ github.repository_owner }}/insurance-platform-infrastructure
          ref: main
          path: .platform

      # yq and jq are preinstalled on ubuntu-latest.
      - name: Read deployment descriptor
        id: descriptor
        run: |
          echo "service=$(yq '.service.name' deploy/service.yaml)" >> "$GITHUB_OUTPUT"
          echo "region=$(yq '.region' deploy/environments/${{ inputs.environment }}.yaml)" >> "$GITHUB_OUTPUT"

      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::${{ inputs.aws-account-id }}:role/insurance-${{ inputs.environment }}-deploy-${{ steps.descriptor.outputs.service }}
          aws-region: ${{ steps.descriptor.outputs.region }}

      - name: Deploy
        # .platform is a checkout inside the service's working tree: hide it from the "dirty tree" check.
        run: |
          echo ".platform/" >> .git/info/exclude
          .platform/scripts/deploy-service.sh . "${{ inputs.environment }}"
```
