"use strict";

// Offline. Inspect all CDK stages, not only the stage selected for deployment.
const { readFileSync, realpathSync, existsSync } = require("node:fs");
const { join, relative, resolve, isAbsolute } = require("node:path");
const { isDeepStrictEqual: same } = require("node:util");

const { expectedAccount } = require("../config/environments");
const stack = "PortfolioProd-Portfolio-prod-AssistantEdge";
const host = "ai.lynxpardelle.com";
const distribution = "AssistantDistribution4AFF948F";
const acl = "portfolio-prod-assistant-edge";
const link = { "Fn::GetAtt": ["AssistantAcl", "Arn"] };
const arn = { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":cloudfront::" + expectedAccount + ":distribution/", { Ref: distribution }]] };
const check = (condition, reason) => { if (!condition) throw new Error(reason); };

function verifyTemplate(name, template) {
  const edge = name === stack;
  const resources = template.Resources;
  check(resources && Object.keys(resources).length, name + ": missing resources");
  for (const [id, r] of Object.entries(resources)) {
    const allowedAcl = edge && id === "AssistantAcl" && r.Type === "AWS::WAFv2::WebACL";
    const allowedPlan = edge && id === "FreePlan" && r.Type === "AWS::PricingPlanManager::Subscription";
    check(!/^AWS::WAF/i.test(r.Type) || allowedAcl, name + ": unexpected WAF resource " + id);
    check(!/^AWS::PricingPlanManager::/i.test(r.Type) || allowedPlan, name + ": unexpected subscription " + id);
    check(!["AWS::CloudFormation::Stack", "AWS::CloudFormation::StackSet", "AWS::FMS::Policy"].includes(r.Type),
      name + ": nested or managed resource requires explicit review " + id);
    const cfg = r.Properties?.DistributionConfig;
    if (edge && id === distribution) continue;
    check(!Object.hasOwn(cfg || {}, "WebACLId") && !Object.hasOwn(r.Properties || {}, "WebACLId"),
      name + ": unexpected WebACL association " + id);
    check(!cfg?.Aliases?.includes?.(host), name + ": duplicate assistant distribution");
  }
  if (!edge) return;
  const get = (id, type) => {
    const r = resources[id];
    check(r?.Type === "AWS::" + type && !r.Condition && r.Properties, "Missing or conditional " + id);
    return r.Properties;
  };
  const p = get("FreePlan", "PricingPlanManager::Subscription");
  check(same(p, {PlanFamily:"CloudFront", PlanTier:"FREE", ResourceArns:[arn,link]}),
    "FreePlan must be literal FREE and cover exactly this distribution and ACL");
  const w = get("AssistantAcl", "WAFv2::WebACL");
  check(w.Name === acl && w.Scope === "CLOUDFRONT" && same(w.DefaultAction, {Allow:{}}), "Unexpected ACL");
  const rule = w.Rules?.[0];
  check(w.Rules?.length === 1 && rule?.Name === "ViewerRate" && rule.Priority === 1 && same(rule.Action,{Block:{}})
    && same(rule.Statement,{RateBasedStatement:{AggregateKeyType:"IP",EvaluationWindowSec:300,Limit:60}}),
    "Expected only ViewerRate: 60 requests/IP in 300 seconds, block");
  const d = get(distribution,"CloudFront::Distribution").DistributionConfig;
  check(same(d?.WebACLId,link) && d.Enabled === true && same(d.Aliases,[host])
    && d.ViewerCertificate?.AcmCertificateArn, "Keep the distribution, TLS and WAF association");
  const viewer = get("AssistantViewerAddress64258629","CloudFront::Function");
  check(viewer.FunctionCode?.includes("x-portfolio-viewer-ip")
    && d.DefaultCacheBehavior?.ViewerProtocolPolicy === "https-only"
    && d.DefaultCacheBehavior?.FunctionAssociations?.length === 1
    && d.DefaultCacheBehavior.FunctionAssociations.some(a => a.EventType === "viewer-request"
      && same(a.FunctionARN,{"Fn::GetAtt":["AssistantViewerAddress64258629","FunctionARN"]})),
    "Keep HTTPS and the viewer IP function");
  const oac = get("AssistantOriginControl","CloudFront::OriginAccessControl").OriginAccessControlConfig;
  check(oac?.SigningBehavior === "always" && oac.SigningProtocol === "sigv4" && oac.OriginAccessControlOriginType === "lambda"
    && d.Origins?.length === 1 && same(d.Origins[0].OriginAccessControlId,{"Fn::GetAtt":["AssistantOriginControl","Id"]})
    && get("AssistantUrl","Lambda::Url").AuthType === "AWS_IAM","Keep the signed Lambda origin");
  for (const [id,action] of [["AllowOriginUrl","lambda:InvokeFunctionUrl"],["AllowOriginInvoke","lambda:InvokeFunction"]]) {
    const permission = get(id,"Lambda::Permission");
    check(permission.Principal === "cloudfront.amazonaws.com" && permission.Action === action
      && same(permission.SourceArn,arn), "Keep restricted Lambda permission " + id);
  }
  const alias = get("AssistantAlias54F06EEE","Route53::RecordSet");
  check(alias.Name === host+"." && same(alias.AliasTarget?.DNSName,{"Fn::GetAtt":[distribution,"DomainName"]}),
    "Keep the assistant DNS alias");
}

function verifyAssembly(directory, requireEdge) {
  const base = realpathSync(directory);
  const confined = (dir, file) => {
    const path = realpathSync(resolve(dir, file));
    const rel = relative(base, path);
    check(rel && !isAbsolute(rel) && !rel.startsWith(".."),"Path escapes the CDK assembly");
    return path;
  };
  const dirs = new Set(), stacks = new Set();
  const read = file => JSON.parse(readFileSync(file,"utf8"));
  function visit(dir) {
    check(!dirs.has(dir),"Duplicate CDK assembly");
    dirs.add(dir);
    const manifest = read(confined(dir,"manifest.json"));
    for (const item of Object.values(manifest.artifacts)) {
      if (item.type === "cdk:cloud-assembly") visit(confined(dir,item.properties.directoryName));
      if (item.type !== "aws:cloudformation:stack") continue;
      const {stackName, templateFile} = item.properties;
      check(stackName && !stacks.has(stackName), "Missing or duplicate stack name");
      stacks.add(stackName);
      verifyTemplate(stackName,read(confined(dir,templateFile)));
    }
  }
  visit(base);
  for (const stage of ["Dev","Tst","Prod"]) {
    check(stacks.has("Portfolio"+stage+"-Portfolio-"+stage.toLowerCase()+"-Api"),"Missing stage " + stage);
  }
  check(stacks.has(stack) === requireEdge, requireEdge ? "AssistantEdge omitted" : "Unexpected AssistantEdge");
  return stacks.size;
}

if (require.main === module) {
  const root = join(__dirname,"..");
  const present = existsSync(join(root,"lib/stacks/assistant-edge-stack.js"));
  // Legacy branches don't own AssistantEdge. The live check still applies to them.
  const required = process.argv.includes("--require-edge") || (present && !process.argv.includes("--non-production"));
  const count = verifyAssembly(join(root,"cdk.out"), required);
  console.log("Validated %d stacks. AssistantEdge: %s.", count, required ? "FREE / ViewerRate" : "managed separately");
}
module.exports = { verifyTemplate, verifyAssembly, stack, distribution };
