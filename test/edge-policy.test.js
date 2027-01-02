"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { expectedAccount } = require("../config/environments");
const { verifyTemplate, verifyAssembly, stack, distribution } = require("../scripts/verify-edge.cjs");

const host = "ai.lynxpardelle.com";
const viewer = "AssistantViewerAddress64258629";
const get = (id, field) => ({ "Fn::GetAtt": [id, field] });
const resource = (type, Properties = {}) => ({ Type: "AWS::" + type, Properties });
const distributionArn = () => ({
  "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" },
    ":cloudfront::" + expectedAccount + ":distribution/", { Ref: distribution }]],
});
const permission = Action => resource("Lambda::Permission", {
  Action, Principal: "cloudfront.amazonaws.com", SourceArn: distributionArn(),
});

function fixture() {
  const rate = { AggregateKeyType: "IP", EvaluationWindowSec: 300, Limit: 60 };
  const rule = {
    Name: "ViewerRate", Priority: 1, Action: { Block: {} },
    Statement: { RateBasedStatement: rate },
  };
  const behavior = {
    ViewerProtocolPolicy: "https-only",
    FunctionAssociations: [{ EventType: "viewer-request", FunctionARN: get(viewer, "FunctionARN") }],
  };
  const config = {
    Enabled: true, Aliases: [host], WebACLId: get("AssistantAcl", "Arn"),
    ViewerCertificate: { AcmCertificateArn: "test-certificate" },
    DefaultCacheBehavior: behavior,
    Origins: [{ OriginAccessControlId: get("AssistantOriginControl", "Id") }],
  };
  const plan = {
    PlanFamily: "CloudFront", PlanTier: "FREE",
    ResourceArns: [distributionArn(), get("AssistantAcl", "Arn")],
  };
  const resources = {
    FreePlan: resource("PricingPlanManager::Subscription", plan),
    AssistantAcl: resource("WAFv2::WebACL", {
      Name: "portfolio-prod-assistant-edge", Scope: "CLOUDFRONT",
      DefaultAction: { Allow: {} }, Rules: [rule],
    }),
    [distribution]: resource("CloudFront::Distribution", { DistributionConfig: config }),
    [viewer]: resource("CloudFront::Function", {
      FunctionCode: 'function handler(e) { e.request.headers["x-portfolio-viewer-ip"] = { value: e.viewer.ip }; return e.request; }',
    }),
    AssistantOriginControl: resource("CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: {
        SigningBehavior: "always", SigningProtocol: "sigv4", OriginAccessControlOriginType: "lambda",
      },
    }),
    AssistantUrl: resource("Lambda::Url", { AuthType: "AWS_IAM" }),
    AllowOriginUrl: permission("lambda:InvokeFunctionUrl"),
    AllowOriginInvoke: permission("lambda:InvokeFunction"),
    AssistantAlias54F06EEE: resource("Route53::RecordSet", {
      Name: host + ".", AliasTarget: { DNSName: get(distribution, "DomainName") },
    }),
  };
  return { template: { Resources: resources }, resources, plan, config, behavior, rule, rate };
}

test("accepts the single FREE edge plan with ViewerRate and signed origin", () => {
  assert.doesNotThrow(() => verifyTemplate(stack, fixture().template));
});

for (const [name, mutate, reason] of [
  ["paid tier", f => f.plan.PlanTier = "PRO", /FreePlan/],
  ["dynamic tier", f => f.plan.PlanTier = { Ref: "Tier" }, /FreePlan/],
  ["missing ACL coverage", f => f.plan.ResourceArns.pop(), /FreePlan/],
  ["other distribution", f => f.plan.ResourceArns[0] = { Ref: "Other" }, /FreePlan/],
  ["additional plan", f => f.resources.OtherPlan = f.resources.FreePlan, /unexpected subscription/],
  ["detached ACL", f => delete f.config.WebACLId, /association/],
  ["different ACL", f => f.config.WebACLId = get("Other", "Arn"), /association/],
  ["regional scope", f => f.resources.AssistantAcl.Properties.Scope = "REGIONAL", /Unexpected ACL/],
  ["second rule", f => f.resources.AssistantAcl.Properties.Rules.push(f.rule), /ViewerRate/],
  ["different priority", f => f.rule.Priority = 2, /ViewerRate/],
  ["count instead of block", f => f.rule.Action = { Count: {} }, /ViewerRate/],
  ["higher limit", f => f.rate.Limit = 61, /ViewerRate/],
  ["shorter window", f => f.rate.EvaluationWindowSec = 60, /ViewerRate/],
  ["forwarded IP", f => f.rate.AggregateKeyType = "FORWARDED_IP", /ViewerRate/],
  ["scope exception", f => f.rate.ScopeDownStatement = {}, /ViewerRate/],
  ["missing viewer event", f => f.behavior.FunctionAssociations.pop(), /viewer/i],
  ["different viewer function", f => f.behavior.FunctionAssociations[0].FunctionARN = get("Other", "FunctionARN"), /viewer/i],
  ["second viewer event", f => f.behavior.FunctionAssociations.push({
    EventType: "viewer-response", FunctionARN: get("Other", "FunctionARN"),
  }), /viewer/i],
  ["unsigned origin", f => f.resources.AssistantOriginControl.Properties.OriginAccessControlConfig.SigningBehavior = "never", /signed Lambda/],
  ["public function URL", f => f.resources.AssistantUrl.Properties.AuthType = "NONE", /signed Lambda/],
  ["wildcard principal", f => f.resources.AllowOriginUrl.Properties.Principal = "*", /permission/],
  ["wildcard source", f => f.resources.AllowOriginInvoke.Properties.SourceArn = "*", /permission/],
  ["missing invoke permission", f => delete f.resources.AllowOriginInvoke, /AllowOriginInvoke/],
]) {
  test("rejects " + name, () => {
    const f = fixture();
    mutate(f);
    assert.throws(() => verifyTemplate(stack, f.template), reason);
  });
}

for (const [type, scope] of [
  ["WAFv2::WebACL", "REGIONAL"], ["WAFv2::WebACL", "CLOUDFRONT"],
  ["WAF::WebACL"], ["WAFRegional::WebACL"], ["WAFv2::WebACLAssociation"],
]) {
  test("rejects extra " + type + " " + (scope || "resource"), () => {
    const { resources, template } = fixture();
    resources.Extra = resource(type, scope ? { Scope: scope } : {});
    assert.throws(() => verifyTemplate(stack, template), /unexpected WAF/);
  });
}

test("other stacks cannot own the assistant, a subscription or an ACL association", () => {
  const { resources } = fixture();
  const other = "PortfolioDev-Portfolio-dev-Api";
  const check = Resources => verifyTemplate(other, { Resources });
  assert.throws(() => check({ AssistantAcl: resources.AssistantAcl }), /unexpected WAF/);
  assert.throws(() => check({ FreePlan: resources.FreePlan }), /unexpected subscription/);
  assert.throws(() => check({ Copy: resources[distribution] }), /unexpected WebACL association/);
});

test("a CDK manifest must include every API stage and the expected edge stack", t => {
  const dir = mkdtempSync(join(tmpdir(), "edge-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (file, content) => writeFileSync(join(dir, file), JSON.stringify(content));
  const item = (stackName, templateFile) => ({
    type: "aws:cloudformation:stack", properties: { stackName, templateFile },
  });
  const artifacts = {};
  save("api.json", { Resources: { Api: resource("ApiGatewayV2::Api") } });
  save("edge.json", fixture().template);
  for (const stage of ["Dev", "Tst", "Prod"]) {
    artifacts[stage] = item("Portfolio" + stage + "-Portfolio-" + stage.toLowerCase() + "-Api", "api.json");
  }
  save("manifest.json", { artifacts });
  assert.equal(verifyAssembly(dir, false), 3);
  assert.throws(() => verifyAssembly(dir, true), /AssistantEdge omitted/);
  artifacts.Edge = item(stack, "edge.json");
  save("manifest.json", { artifacts });
  assert.equal(verifyAssembly(dir, true), 4);
  assert.throws(() => verifyAssembly(dir, false), /Unexpected AssistantEdge/);
  delete artifacts.Tst;
  save("manifest.json", { artifacts });
  assert.throws(() => verifyAssembly(dir, true), /Missing stage Tst/);
});
