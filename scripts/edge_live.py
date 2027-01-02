"""Read-only check of the public assistant. Run with python scripts/edge_live.py."""

import hashlib
import re
import sys
from pathlib import Path


REGION = "us-east-1"
HOST = "ai.lynxpardelle.com"
ACL_NAME = "portfolio-prod-assistant-edge"
DISTRIBUTION_ID = "E13IVXTJZ8889O"
CONFIG = Path(__file__).resolve().parents[1] / "config" / "environments.js"

# SHA-256 of the deployed identities, never learned from the current AWS response.
ACL_ID_HASH = "cef12119a35cc135ca064f8fcabe42d6f79df4d0d7e967e49cee30387ed9466c"
OAC_ID_HASH = "9b48a383ab05b1d1468f4c4a5b47737b6e11985ce28af945da6cc5c14ed75310"
VIEWER_ARN_HASH = "9d95a1e3f4136be5690a3559ca9c001ad09c460e0384c1429ef79e39aa088a09"
FREE_PLAN_ARN_HASH = "b884515ddcc9ef6cf3da6ead2ebd6f8e4c05b070325efd9eaeb11ce830946a2e"


class Drift(Exception):
    """A confirmed difference. Messages must never contain AWS response data."""


def require(ok, message):
    if not ok:
        raise Drift(message)


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def expected_account():
    source = CONFIG.read_text(encoding="utf-8")
    match = re.findall(r'^const\s+expectedAccount\s*=\s*"(\d{12})";\s*$', source, re.MULTILINE)
    if len(match) != 1:
        raise ValueError("Cannot determine expected account")
    return match[0]


def entries(fetch, key, token, **options):
    """WAF uses NextMarker and Pricing Plan Manager uses nextToken."""
    seen = set()
    while True:
        page = fetch(**options)
        if not isinstance(page[key], list):
            raise ValueError("Incomplete list")
        yield from page[key]
        marker = page.get(token)
        if marker is None or marker == "":
            return
        if not isinstance(marker, str) or marker in seen:
            raise ValueError("Invalid pagination")
        seen.add(marker)
        options[token] = marker


def web_acls(waf, scope):
    return list(entries(waf.list_web_acls, "WebACLs", "NextMarker", Scope=scope, Limit=100))


def check_acl(waf, account):
    acls = web_acls(waf, "CLOUDFRONT")
    require(len(acls) == 1, "Expected exactly one CloudFront web ACL.")
    item = acls[0]
    acl_id = item["Id"]
    arn = f"arn:aws:wafv2:{REGION}:{account}:global/webacl/{ACL_NAME}/{acl_id}"
    require(digest(acl_id) == ACL_ID_HASH and item["Name"] == ACL_NAME and item["ARN"] == arn,
            "Unexpected CloudFront web ACL.")
    acl = waf.get_web_acl(Name=ACL_NAME, Scope="CLOUDFRONT", Id=acl_id)["WebACL"]
    require(acl["ARN"] == arn and acl["Id"] == acl_id and acl["Name"] == ACL_NAME
            and acl["DefaultAction"] == {"Allow": {}} and len(acl["Rules"]) == 1
            and not acl.get("PreProcessFirewallManagerRuleGroups")
            and not acl.get("PostProcessFirewallManagerRuleGroups"),
            "Unexpected web ACL identity, default action or rule count.")
    rule = acl["Rules"][0]
    expected = {"Limit": 60, "AggregateKeyType": "IP", "EvaluationWindowSec": 300}
    require(rule["Name"] == "ViewerRate" and rule["Priority"] == 1
            and rule.get("Action") == {"Block": {}}
            and rule["Statement"] == {"RateBasedStatement": expected},
            "ViewerRate must block per IP at 60 requests per 300 seconds.")
    return arn


def check_distribution(cdn, account, acl_arn):
    dist = cdn.get_distribution(Id=DISTRIBUTION_ID)["Distribution"]
    arn = f"arn:aws:cloudfront::{account}:distribution/{DISTRIBUTION_ID}"
    config = dist["DistributionConfig"]
    require(dist["Id"] == DISTRIBUTION_ID and dist["ARN"] == arn and dist["Status"] == "Deployed"
            and config["Enabled"] is True and config["Aliases"]["Items"] == [HOST]
            and not config.get("Staging") and not config.get("ContinuousDeploymentPolicyId")
            and config.get("WebACLId") == acl_arn,
            "Unexpected distribution identity, status, domain or web ACL association.")
    cert = config["ViewerCertificate"]
    behavior = config["DefaultCacheBehavior"]
    require(cert.get("ACMCertificateArn", "").startswith(f"arn:aws:acm:{REGION}:{account}:certificate/")
            and cert.get("SSLSupportMethod") == "sni-only"
            and cert.get("MinimumProtocolVersion") in {"TLSv1.2_2021", "TLSv1.2_2025", "TLSv1.3_2025"}
            and behavior["ViewerProtocolPolicy"] == "https-only",
            "Unexpected viewer certificate or TLS policy.")
    functions = behavior["FunctionAssociations"].get("Items", [])
    require(config["CacheBehaviors"]["Quantity"] == 0
            and behavior["LambdaFunctionAssociations"]["Quantity"] == 0
            and len(functions) == 1 and functions[0]["EventType"] == "viewer-request"
            and digest(functions[0]["FunctionARN"]) == VIEWER_ARN_HASH,
            "Unexpected routing or viewer-request function association.")
    origins = config["Origins"]["Items"]
    require(len(origins) == 1 and origins[0]["Id"] == behavior["TargetOriginId"],
            "Unexpected origin routing.")
    origin = origins[0]
    oac_id = origin.get("OriginAccessControlId", "")
    custom = origin.get("CustomOriginConfig", {})
    require(digest(oac_id) == OAC_ID_HASH and origin["DomainName"].endswith(f".lambda-url.{REGION}.on.aws")
            and custom.get("OriginProtocolPolicy") == "https-only"
            and custom.get("OriginSslProtocols", {}).get("Items") == ["TLSv1.2"],
            "Unexpected Lambda origin, TLS or origin access control association.")
    oac = cdn.get_origin_access_control(Id=oac_id)["OriginAccessControl"]
    signing = oac["OriginAccessControlConfig"]
    require(oac["Id"] == oac_id and signing["OriginAccessControlOriginType"] == "lambda"
            and signing["SigningProtocol"] == "sigv4" and signing["SigningBehavior"] == "always",
            "The Lambda origin must always use SigV4.")
    return arn


def check_plan(pricing, resources):
    plans = entries(pricing.list_subscriptions, "subscriptionSummaries", "nextToken")
    # Detect overlaps on either resource, including paid plans on later pages.
    matches = []
    for plan in plans:
        covered = plan["resourceArns"]
        if not isinstance(covered, list) or not covered or not all(isinstance(arn, str) for arn in covered):
            raise ValueError("Incomplete subscription inventory")
        if resources.intersection(covered):
            matches.append(plan)
    require(len(matches) == 1 and digest(matches[0]["arn"]) == FREE_PLAN_ARN_HASH,
            "Expected only the original FreePlan subscription for both resources.")
    summary = matches[0]
    detail = pricing.get_subscription(arn=summary["arn"])["subscription"]
    for plan in (summary, detail):
        require(plan["arn"] == summary["arn"] and plan["planFamily"] == "CloudFront"
                and plan["planTier"] == "FREE" and plan["status"] == "ACTIVE"
                and len(plan["resourceArns"]) == 2 and set(plan["resourceArns"]) == resources
                and not any(value is not None for key, value in plan.items()
                            if "pending" in key.lower() or "scheduled" in key.lower()),
                "The active FreePlan coverage or scheduled changes differ from expectations.")


def check_live(session):
    account = expected_account()
    require(session.client("sts").get_caller_identity()["Account"] == account,
            "Unexpected AWS account.")
    acl_arn = check_acl(session.client("wafv2", region_name=REGION), account)
    dist_arn = check_distribution(session.client("cloudfront"), account, acl_arn)
    check_plan(session.client("pricing-plan-manager"), {dist_arn, acl_arn})
    regions = session.client("ec2").describe_regions(AllRegions=False)["Regions"]
    names = {region["RegionName"] for region in regions}
    if REGION not in names or len(names) != len(regions):
        raise ValueError("Incomplete region inventory")
    for name in sorted(names):
        require(not web_acls(session.client("wafv2", region_name=name), "REGIONAL"),
                "Unexpected regional web ACL.")
    return len(names)


def main():
    try:
        import boto3

        count = check_live(boto3.Session(region_name=REGION))
    except Drift as error:
        print(f"Edge drift: {error}", file=sys.stderr)
        return 1
    except Exception:
        # SDK messages and tracebacks can include resource IDs, ARNs or request data.
        print("Edge check incomplete. Verify SDK, read permissions and AWS availability.", file=sys.stderr)
        return 2
    print(f"Edge check passed for {HOST}. Active FREE coverage, ViewerRate and TLS verified. "
          f"No regional web ACLs in {count} enabled regions.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
