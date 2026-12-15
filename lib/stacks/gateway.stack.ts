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
 * public port. It is a Service Connect client of identity, customer, product and quotation; where it routes each subgraph is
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
