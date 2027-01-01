"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { existsSync } = require("node:fs");
const path = require("node:path");
const cdk = require("aws-cdk-lib");
const { Match, Template } = require("aws-cdk-lib/assertions");

const { ApiStack } = require("../lib/stacks/api-stack");
const { DataStack } = require("../lib/stacks/data-stack");
const { FrontendStack } = require("../lib/stacks/frontend-stack");
const { ObservabilityStack } = require("../lib/stacks/observability-stack");
const {
  buildParameterName,
  buildResourceName,
  removalPolicyForEnvironment,
} = require("../lib/project-helpers");

const testEnvironment = {
  account: "123456789012",
  region: "us-east-1",
  name: "dev",
  stageId: "PortfolioDev",
  branch: "dev",
  apiDomainName: "api.dev.lynxpardelle.com",
  hostedZoneName: "lynxpardelle.com",
  hostedZoneId: "Z05088763QG63CC5SE7PN",
  assetDomainName: "assets.lynxpardelle.com",
  currentAssetsBucketName: "lynx-portfolio",
  currentAssetsDistributionId: "EPT5BBK0QX89M",
  frontendHosting: {
    architecture: "cloudfront-s3-lambda-ssr",
    apiBaseUrl: "https://api.lynxpardelle.com",
    artifactBucketName: "lynx-portfolio",
    artifactBasePrefix: "frontend/angular-ssr/dev",
    staticOriginDomainName: "assets.lynxpardelle.com",
    publisherRepository: "LynxPardelle/lynx-portfolio-angular",
    manifestKeyPattern: "frontend/angular-ssr/dev/releases/{releaseId}/manifest.json",
    staticPrefixPattern: "frontend/angular-ssr/dev/releases/{releaseId}/browser",
    serverBundlePrefixPattern: "frontend/angular-ssr/dev/releases/{releaseId}/server",
    ssrRuntime: "nodejs22.x",
  },
  removalPolicy: "destroy",
};

test("buildResourceName prefixes portfolio environment and service", () => {
  assert.equal(
    buildResourceName(testEnvironment, "migration", "mongo-source"),
    "portfolio-dev-migration-mongo-source"
  );
});

test("buildParameterName creates stable portfolio parameter paths", () => {
  assert.equal(
    buildParameterName(testEnvironment, "assets/bucket-name"),
    "/portfolio/dev/assets/bucket-name"
  );
});

test("removalPolicyForEnvironment maps environment policy strings", () => {
  assert.equal(removalPolicyForEnvironment(testEnvironment), cdk.RemovalPolicy.DESTROY);
  assert.equal(
    removalPolicyForEnvironment({ ...testEnvironment, removalPolicy: "retain" }),
    cdk.RemovalPolicy.RETAIN
  );
});

test("DataStack publishes non-secret foundation references", () => {
  const app = new cdk.App();
  const stack = new DataStack(app, "TestDataStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: testEnvironment,
  });
  const template = Template.fromStack(stack);

  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/environment/name",
    Type: "String",
    Value: "dev",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/api/domain-name",
    Type: "String",
    Value: "api.dev.lynxpardelle.com",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/assets/bucket-name",
    Type: "String",
    Value: "lynx-portfolio",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/assets/distribution-id",
    Type: "String",
    Value: "EPT5BBK0QX89M",
  });
  template.resourceCountIs("AWS::SecretsManager::Secret", 0);
  template.resourceCountIs("Custom::PortfolioSecureStringParameter", 0);

  assert.equal(Object.keys(template.findResources("AWS::S3::Bucket")).length, 0);
  assert.equal(Object.keys(template.findResources("AWS::CloudFront::Distribution")).length, 0);
});

test("DataStack creates DynamoDB tables for portfolio content contexts", () => {
  const app = new cdk.App();
  const stack = new DataStack(app, "TestDynamoDataStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: testEnvironment,
  });
  const template = Template.fromStack(stack);

  for (const tableName of [
    "portfolio-dev-main",
    "portfolio-dev-articles",
    "portfolio-dev-article-sections",
    "portfolio-dev-article-categories",
    "portfolio-dev-files",
    "portfolio-dev-migration-manifests",
  ]) {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: tableName,
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
    });
  }

  assert.equal(Object.keys(template.findResources("AWS::DynamoDB::Table")).length, 6);
});

test("prod DynamoDB tables enable point in time recovery", () => {
  const app = new cdk.App();
  const stack = new DataStack(app, "TestProdDataStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: { ...testEnvironment, name: "prod", removalPolicy: "retain" },
  });
  const template = Template.fromStack(stack);
  const tables = template.findResources("AWS::DynamoDB::Table");

  for (const table of Object.values(tables)) {
    assert.deepEqual(table.Properties.PointInTimeRecoverySpecification, {
      PointInTimeRecoveryEnabled: true,
    });
  }
});

test("ApiStack creates read-only public Lambda and HTTP API", () => {
  const app = new cdk.App();
  const dataStack = new DataStack(app, "TestApiDataStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: testEnvironment,
  });
  const apiStack = new ApiStack(app, "TestApiStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: testEnvironment,
    tables: dataStack.tables,
  });
  const template = Template.fromStack(apiStack);

  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "portfolio-dev-public-api",
    Runtime: "nodejs24.x",
    MemorySize: 256,
    Timeout: 10,
  });
  template.hasResourceProperties("AWS::ApiGatewayV2::Api", {
    Name: "portfolio-dev-public-api",
    ProtocolType: "HTTP",
  });
  template.resourceCountIs("AWS::DynamoDB::Table", 1);
  template.hasResourceProperties("AWS::DynamoDB::Table", { TableName: "portfolio-dev-editorial-drafts" });
  template.hasResourceProperties("AWS::ApiGatewayV2::Route", {
    RouteKey: "GET /api/editorial/drafts", AuthorizationType: "JWT", AuthorizationScopes: ["openid"],
  });
  for (const method of ["GET", "PUT"]) {
    template.hasResourceProperties("AWS::ApiGatewayV2::Route", {
      RouteKey: `${method} /api/editorial/settings`, AuthorizationType: "JWT", AuthorizationScopes: ["openid"],
    });
  }
  template.resourceCountIs("AWS::Cognito::UserPool", 1);
  template.resourceCountIs("AWS::Cognito::UserPoolClient", 1);
  for (const groupName of ["admin", "editor"]) {
    template.hasResourceProperties("AWS::Cognito::UserPoolGroup", { GroupName: groupName });
  }
  template.hasResourceProperties("AWS::Cognito::UserPool", { MfaConfiguration: "ON", EnabledMfas: ["SOFTWARE_TOKEN_MFA"] });
  assert.equal(Object.keys(template.findResources("AWS::ApiGatewayV2::DomainName")).length, 0);
});

test("prod ApiStack maps the public API to api.lynxpardelle.com", () => {
  const app = new cdk.App();
  const environment = {
    ...testEnvironment,
    name: "prod",
    apiDomainName: "api.lynxpardelle.com",
    apiCustomDomainEnabled: true,
    apiCertificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/example",
    removalPolicy: "retain",
  };
  const dataStack = new DataStack(app, "TestProdApiDataStack", {
    env: { account: environment.account, region: environment.region },
    environment,
  });
  const apiStack = new ApiStack(app, "TestProdApiStack", {
    env: { account: environment.account, region: environment.region },
    environment,
    tables: dataStack.tables,
  });
  const template = Template.fromStack(apiStack);

  template.hasResourceProperties("AWS::ApiGatewayV2::DomainName", {
    DomainName: "api.lynxpardelle.com",
  });
  template.resourceCountIs("AWS::ApiGatewayV2::ApiMapping", 1);
  template.resourceCountIs("AWS::Route53::RecordSet", 2);
  template.hasResourceProperties("AWS::Route53::RecordSet", {
    Name: "api.lynxpardelle.com.",
    Type: "A",
  });
  template.hasResourceProperties("AWS::Route53::RecordSet", {
    Name: "api.lynxpardelle.com.",
    Type: "AAAA",
  });
});

test("production assistant keeps quotas and indexing without the optional budget metric or alarm", {
  skip: !existsSync(path.resolve(__dirname, "../.assistant-build/strands/__init__.py")) && "Run python scripts/package-assistant.py first",
}, () => {
  const app = new cdk.App({ context: { "aws:cdk:disable-asset-staging": true } });
  const environment = { ...testEnvironment, name: "prod", assistantEnabled: true, removalPolicy: "retain" };
  const env = { account: environment.account, region: environment.region };
  const dataStack = new DataStack(app, "AssistantData", { env, environment });
  const api = new ApiStack(app, "AssistantApi", { env, environment, tables: dataStack.tables });
  const template = Template.fromStack(api);
  template.hasResourceProperties("AWS::DynamoDB::Table", { TableName: "portfolio-prod-assistant-quotas" });
  template.hasResourceProperties("AWS::Lambda::Function", { FunctionName: "portfolio-prod-assistant-query", ReservedConcurrentExecutions: 3 });
  template.hasResourceProperties("AWS::Events::Rule", { ScheduleExpression: "rate(30 minutes)" });
  template.resourceCountIs("AWS::Logs::MetricFilter", 0);
  template.resourceCountIs("AWS::CloudWatch::Alarm", 0);
});

test("FrontendStack publishes Angular SSR artifact contract without hosting resources", () => {
  const app = new cdk.App();
  const stack = new FrontendStack(app, "TestFrontendStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: testEnvironment,
  });
  const template = Template.fromStack(stack);

  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/hosting-architecture",
    Type: "String",
    Value: "cloudfront-s3-lambda-ssr",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/api-base-url",
    Type: "String",
    Value: "https://api.lynxpardelle.com",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/artifact-bucket-name",
    Type: "String",
    Value: "lynx-portfolio",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/artifact-base-prefix",
    Type: "String",
    Value: "frontend/angular-ssr/dev",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/manifest-key-pattern",
    Type: "String",
    Value: "frontend/angular-ssr/dev/releases/{releaseId}/manifest.json",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/static-prefix-pattern",
    Type: "String",
    Value: "frontend/angular-ssr/dev/releases/{releaseId}/browser",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/portfolio/dev/frontend/server-bundle-prefix-pattern",
    Type: "String",
    Value: "frontend/angular-ssr/dev/releases/{releaseId}/server",
  });

  assert.equal(Object.keys(template.findResources("AWS::S3::Bucket")).length, 0);
  assert.equal(Object.keys(template.findResources("AWS::CloudFront::Distribution")).length, 0);
  assert.equal(Object.keys(template.findResources("AWS::Lambda::Function")).length, 0);
  assert.equal(Object.keys(template.findResources("AWS::ApiGatewayV2::Api")).length, 0);
});

test("FrontendStack deploys Lambda SSR and CloudFront when release id is configured", () => {
  const app = new cdk.App();
  const environment = {
    ...testEnvironment,
    frontendHosting: {
      ...testEnvironment.frontendHosting,
      releaseId: "test-release",
      manifestKey: "frontend/angular-ssr/dev/releases/test-release/manifest.json",
      staticPrefix: "frontend/angular-ssr/dev/releases/test-release/browser",
      serverBundleKey: "frontend/angular-ssr/dev/releases/test-release/server/ssr-handler.zip",
      ssrRuntime: "nodejs22.x",
      ssrMemorySizeMb: 512,
      ssrTimeoutSeconds: 15,
      cachePriceClass: "PRICE_CLASS_100",
      domainName: "dev.lynxpardelle.com",
      certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/frontend",
      route53RecordsEnabled: true,
    },
  };
  const stack = new FrontendStack(app, "TestFrontendHostingStack", {
    env: { account: environment.account, region: environment.region },
    environment,
  });
  const template = Template.fromStack(stack);

  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "portfolio-dev-frontend-ssr",
    Runtime: "nodejs24.x",
    Handler: "index.handler",
    MemorySize: 512,
    Timeout: 15,
    Architectures: ["arm64"],
    Code: {
      S3Bucket: "lynx-portfolio",
      S3Key: "frontend/angular-ssr/dev/releases/test-release/server/ssr-handler.zip",
    },
  });
  template.hasResourceProperties("AWS::Lambda::Url", {
    AuthType: "AWS_IAM",
  });
  template.hasResourceProperties("AWS::Lambda::Permission", {
    Action: "lambda:InvokeFunctionUrl",
    Principal: "cloudfront.amazonaws.com",
    FunctionUrlAuthType: "AWS_IAM",
  });
  template.hasResourceProperties("AWS::Lambda::Permission", {
    Action: "lambda:InvokeFunction",
    Principal: "cloudfront.amazonaws.com",
  });
  template.hasResourceProperties("AWS::CloudFront::Distribution", {
    DistributionConfig: {
      Enabled: true,
      Aliases: ["dev.lynxpardelle.com"],
      PriceClass: "PriceClass_100",
    },
  });
  template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
    ResponseHeadersPolicyConfig: Match.objectLike({
      Name: "portfolio-dev-frontend-headers",
      SecurityHeadersConfig: Match.objectLike({
        ContentSecurityPolicy: Match.objectLike({
          ContentSecurityPolicy: Match.stringLikeRegexp("frame-ancestors 'self'"),
          Override: true,
        }),
        ContentTypeOptions: {
          Override: true,
        },
        FrameOptions: {
          FrameOption: "SAMEORIGIN",
          Override: true,
        },
        ReferrerPolicy: {
          ReferrerPolicy: "strict-origin-when-cross-origin",
          Override: true,
        },
        StrictTransportSecurity: Match.objectLike({
          AccessControlMaxAgeSec: 31536000,
          IncludeSubdomains: true,
          Override: true,
        }),
      }),
      CustomHeadersConfig: {
        Items: Match.arrayWith([
          {
            Header: "Permissions-Policy",
            Override: true,
            Value: Match.stringLikeRegexp("camera=\\(\\)"),
          },
        ]),
      },
      RemoveHeadersConfig: {
        Items: Match.arrayWith([
          {
            Header: "X-Powered-By",
          },
        ]),
      },
    }),
  });
  const responsePolicies = template.findResources("AWS::CloudFront::ResponseHeadersPolicy");
  const responsePolicy = Object.values(responsePolicies)[0];
  const contentSecurityPolicy =
    responsePolicy.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy;
  assert.doesNotMatch(contentSecurityPolicy, /script-src[^;]*'unsafe-inline'/);
  assert.match(contentSecurityPolicy, /style-src[^;]*'unsafe-inline'/);
  const distributions = template.findResources("AWS::CloudFront::Distribution");
  const distribution = Object.values(distributions)[0];
  const distributionConfig = distribution.Properties.DistributionConfig;
  assert.ok(distributionConfig.DefaultCacheBehavior.ResponseHeadersPolicyId);
  const pathPatterns = distributionConfig.CacheBehaviors.map((behavior) => behavior.PathPattern);
  for (const expectedPattern of ["robots.txt", "sitemap.xml", "manifest.webmanifest", "site.webmanifest", "*.xml", "*.webmanifest"]) {
    assert.ok(pathPatterns.includes(expectedPattern), `missing static behavior for ${expectedPattern}`);
  }
  for (const behavior of distributionConfig.CacheBehaviors) {
    assert.ok(behavior.ResponseHeadersPolicyId, `missing response headers policy for ${behavior.PathPattern}`);
  }
  template.hasResourceProperties("AWS::Route53::RecordSet", {
    Name: "dev.lynxpardelle.com.",
    Type: "A",
  });
  template.hasResourceProperties("AWS::Route53::RecordSet", {
    Name: "dev.lynxpardelle.com.",
    Type: "AAAA",
  });
  template.hasResourceProperties("AWS::Logs::LogGroup", {
    LogGroupName: "/aws/lambda/portfolio-dev-frontend-ssr",
    RetentionInDays: 30,
  });
});

test("prod FrontendStack upserts existing Route53 aliases without native record duplicates", () => {
  const app = new cdk.App();
  const environment = {
    ...testEnvironment,
    name: "prod",
    removalPolicy: "retain",
    frontendHosting: {
      ...testEnvironment.frontendHosting,
      releaseId: "test-release",
      manifestKey: "frontend/angular-ssr/prod/releases/test-release/manifest.json",
      staticPrefix: "frontend/angular-ssr/prod/releases/test-release/browser",
      serverBundleKey: "frontend/angular-ssr/prod/releases/test-release/server/ssr-handler.zip",
      ssrRuntime: "nodejs22.x",
      ssrMemorySizeMb: 512,
      ssrTimeoutSeconds: 15,
      cachePriceClass: "PRICE_CLASS_100",
      domainName: "lynxpardelle.com",
      alternateDomainNames: ["www.lynxpardelle.com"],
      certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/frontend",
      route53RecordsEnabled: true,
      route53RecordManagement: "upsert",
    },
  };
  const stack = new FrontendStack(app, "TestProdFrontendHostingStack", {
    env: { account: environment.account, region: environment.region },
    environment,
  });
  const template = Template.fromStack(stack);

  template.hasResourceProperties("AWS::CloudFront::Distribution", {
    DistributionConfig: {
      Aliases: ["lynxpardelle.com", "www.lynxpardelle.com"],
    },
  });
  template.resourceCountIs("AWS::Route53::RecordSet", 0);
  template.resourceCountIs("Custom::PortfolioFrontendAliasRecords", 1);

  const customResources = template.findResources("Custom::PortfolioFrontendAliasRecords");
  const customResource = Object.values(customResources)[0];
  const createPayload = JSON.stringify(customResource.Properties.Create);
  assert.match(createPayload, /changeResourceRecordSets/);
  assert.match(createPayload, /UPSERT/);
  assert.match(createPayload, /lynxpardelle\.com\./);
  assert.match(createPayload, /www\.lynxpardelle\.com\./);
  assert.match(createPayload, /Fn::GetAtt/);
});

test("ObservabilityStack omits disconnected placeholder resources", () => {
  const app = new cdk.App();
  const stack = new ObservabilityStack(app, "TestObservabilityStack", {
    env: { account: testEnvironment.account, region: testEnvironment.region },
    environment: testEnvironment,
  });
  const template = Template.fromStack(stack);

  template.resourceCountIs("AWS::Logs::LogGroup", 0);
  template.resourceCountIs("AWS::SNS::Topic", 0);
  template.resourceCountIs("AWS::CloudWatch::Dashboard", 0);
  template.resourceCountIs("AWS::CloudWatch::Alarm", 0);
});
