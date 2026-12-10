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
