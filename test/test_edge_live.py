"""Offline contract tests for the read-only edge check. No AWS SDK required."""

import io
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from unittest.mock import Mock, call, patch

from scripts import edge_live as edge


class EdgeLiveTests(unittest.TestCase):
    def setUp(self):
        account = "111122223333"
        self.region = "eu-west-1"
        self.dist_arn = f"arn:aws:cloudfront::{account}:distribution/{edge.DISTRIBUTION_ID}"
        self.acl_arn = f"arn:aws:wafv2:{edge.REGION}:{account}:global/webacl/{edge.ACL_NAME}/acl-id"
        self.plan_arn = f"arn:aws:pricingplanmanager::{account}:subscription/free"
        viewer = f"arn:aws:cloudfront::{account}:function/viewer"
        self.enterContext(patch.multiple(
            edge, expected_account=lambda: account, ACL_ID_HASH=edge.digest("acl-id"),
            OAC_ID_HASH=edge.digest("oac-id"), VIEWER_ARN_HASH=edge.digest(viewer),
            FREE_PLAN_ARN_HASH=edge.digest(self.plan_arn),
        ))
        self.sts = Mock(spec_set=["get_caller_identity"])
        self.sts.get_caller_identity.return_value = {"Account": account}
        self.ec2 = Mock(spec_set=["describe_regions"])
        self.ec2.describe_regions.return_value = {
            "Regions": [{"RegionName": name} for name in (edge.REGION, self.region)]
        }
        self.waf = Mock(spec_set=["list_web_acls", "get_web_acl"])
        self.regional = Mock(spec_set=["list_web_acls"])
        self.regional.list_web_acls.return_value = {"WebACLs": []}
        summary = {"Id": "acl-id", "Name": edge.ACL_NAME, "ARN": self.acl_arn}
        self.waf.list_web_acls.side_effect = [
            {"WebACLs": [], "NextMarker": "more"},
            {"WebACLs": [summary]},
            {"WebACLs": []},
        ]
        self.rate = {"Limit": 60, "EvaluationWindowSec": 300, "AggregateKeyType": "IP"}
        self.rule = {"Name": "ViewerRate", "Priority": 1, "Action": {"Block": {}},
                     "Statement": {"RateBasedStatement": self.rate}}
        self.acl = {**summary, "DefaultAction": {"Allow": {}}, "Rules": [self.rule]}
        self.waf.get_web_acl.return_value = {"WebACL": self.acl}
        self.cdn = Mock(spec_set=["get_distribution", "get_origin_access_control"])
        self.signing = {"OriginAccessControlOriginType": "lambda", "SigningBehavior": "always",
                        "SigningProtocol": "sigv4"}
        self.cdn.get_origin_access_control.return_value = {
            "OriginAccessControl": {"Id": "oac-id", "OriginAccessControlConfig": self.signing}
        }
        self.function = {"EventType": "viewer-request", "FunctionARN": viewer}
        self.behavior = {
            "TargetOriginId": "service", "ViewerProtocolPolicy": "https-only",
            "FunctionAssociations": {"Items": [self.function]},
            "LambdaFunctionAssociations": {"Quantity": 0},
        }
        self.origin = {
            "Id": "service", "DomainName": f"example.lambda-url.{edge.REGION}.on.aws",
            "OriginAccessControlId": "oac-id",
            "CustomOriginConfig": {"OriginProtocolPolicy": "https-only",
                                   "OriginSslProtocols": {"Items": ["TLSv1.2"]}},
        }
        self.config = {
            "Enabled": True, "Aliases": {"Items": [edge.HOST]}, "WebACLId": self.acl_arn,
            "ViewerCertificate": {
                "ACMCertificateArn": f"arn:aws:acm:{edge.REGION}:{account}:certificate/example",
                "SSLSupportMethod": "sni-only", "MinimumProtocolVersion": "TLSv1.2_2021",
            },
            "DefaultCacheBehavior": self.behavior, "Origins": {"Items": [self.origin]},
            "CacheBehaviors": {"Quantity": 0},
        }
        self.dist = {"Id": edge.DISTRIBUTION_ID, "ARN": self.dist_arn, "Status": "Deployed",
                     "DistributionConfig": self.config}
        self.cdn.get_distribution.return_value = {"Distribution": self.dist}
        self.pricing = Mock(spec_set=["get_subscription", "list_subscriptions"])
        self.summary = {
            "arn": self.plan_arn, "status": "ACTIVE", "planFamily": "CloudFront",
            "planTier": "FREE", "resourceArns": [self.dist_arn, self.acl_arn],
        }
        self.detail = deepcopy(self.summary)
        self.pricing.list_subscriptions.side_effect = [
            {"subscriptionSummaries": [{"resourceArns": ["unrelated"], "planTier": "PRO"}],
             "nextToken": "more"},
            {"subscriptionSummaries": [self.summary]},
        ]
        self.pricing.get_subscription.return_value = {"subscription": self.detail}
        clients = {
            ("sts", None): self.sts, ("ec2", None): self.ec2, ("cloudfront", None): self.cdn,
            ("pricing-plan-manager", None): self.pricing, ("wafv2", edge.REGION): self.waf,
            ("wafv2", self.region): self.regional,
        }
        self.session = Mock(spec_set=["client"])
        self.session.client.side_effect = lambda name, region_name=None: clients[name, region_name]

    def test_only_expected_reads_and_both_pagination_formats(self):
        self.assertEqual(edge.check_live(self.session), 2)
        self.ec2.describe_regions.assert_called_once_with(AllRegions=False)
        self.waf.get_web_acl.assert_called_once_with(Name=edge.ACL_NAME, Scope="CLOUDFRONT", Id="acl-id")
        self.cdn.get_distribution.assert_called_once_with(Id=edge.DISTRIBUTION_ID)
        self.cdn.get_origin_access_control.assert_called_once_with(Id="oac-id")
        self.pricing.get_subscription.assert_called_once_with(arn=self.plan_arn)
        self.assertEqual(self.pricing.list_subscriptions.call_args_list, [call(), call(nextToken="more")])
        self.assertEqual(self.waf.list_web_acls.call_args_list, [
            call(Scope="CLOUDFRONT", Limit=100),
            call(Scope="CLOUDFRONT", Limit=100, NextMarker="more"),
            call(Scope="REGIONAL", Limit=100),
        ])
        self.regional.list_web_acls.assert_called_once_with(Scope="REGIONAL", Limit=100)

    def test_wrong_account_stops_before_inventory(self):
        self.sts.get_caller_identity.return_value = {"Account": "000000000000"}
        with self.assertRaises(edge.Drift):
            edge.check_live(self.session)
        self.session.client.assert_called_once_with("sts")

    def test_distribution_and_origin_drift(self):
        for obj, key, bad in [
            (self.dist, "Id", "other"), (self.dist, "Status", "InProgress"),
            (self.config, "Enabled", False), (self.config, "WebACLId", "another"),
            (self.config, "Aliases", {"Items": [edge.HOST, "other.invalid"]}),
            (self.config, "CacheBehaviors", {"Quantity": 1}),
            (self.config["ViewerCertificate"], "MinimumProtocolVersion", "TLSv1"),
            (self.behavior, "ViewerProtocolPolicy", "allow-all"),
            (self.function, "FunctionARN", "another"), (self.function, "EventType", "viewer-response"),
            (self.origin, "OriginAccessControlId", "other"),
            (self.origin["CustomOriginConfig"], "OriginProtocolPolicy", "http-only"),
            (self.signing, "SigningBehavior", "never"), (self.signing, "SigningProtocol", "none"),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: bad}), self.assertRaises(edge.Drift):
                edge.check_distribution(self.cdn, "111122223333", self.acl_arn)

    def test_exact_rate_rule_and_acl(self):
        for obj, key, bad in [
            (self.acl, "Rules", [self.rule, self.rule]), (self.acl, "DefaultAction", {"Block": {}}),
            (self.acl, "Id", "other"), (self.rule, "Name", "other"),
            (self.rule, "Action", {"Count": {}}), (self.rate, "Limit", 100),
            (self.rate, "EvaluationWindowSec", 60), (self.rate, "AggregateKeyType", "FORWARDED_IP"),
            (self.rate, "ScopeDownStatement", {"narrower": {}}),
        ]:
            self.waf.list_web_acls.side_effect = [{"WebACLs": [
                {"Id": "acl-id", "Name": edge.ACL_NAME, "ARN": self.acl_arn}
            ]}]
            with self.subTest(key=key), patch.dict(obj, {key: bad}), self.assertRaises(edge.Drift):
                edge.check_acl(self.waf, "111122223333")

    def test_extra_global_or_regional_acl_on_later_page(self):
        self.waf.list_web_acls.side_effect = [
            {"WebACLs": [self.acl], "NextMarker": "more"}, {"WebACLs": [{"Id": "another"}]},
        ]
        with self.assertRaises(edge.Drift):
            edge.check_live(self.session)
        self.waf.list_web_acls.side_effect = [{"WebACLs": [self.acl]}]
        self.regional.list_web_acls.side_effect = [
            {"WebACLs": [], "NextMarker": "more"}, {"WebACLs": [{"Id": "regional"}]},
        ]
        with self.assertRaisesRegex(edge.Drift, "regional"):
            edge.check_live(self.session)

    def test_overlap_on_either_resource_even_on_later_pages(self):
        for arn in (self.acl_arn, self.dist_arn):
            self.pricing.list_subscriptions.side_effect = [
                {"subscriptionSummaries": [self.summary], "nextToken": "more"},
                {"subscriptionSummaries": [{"resourceArns": [arn], "planTier": "PRO"}]},
            ]
            with self.assertRaises(edge.Drift):
                edge.check_plan(self.pricing, {self.dist_arn, self.acl_arn})
        self.pricing.get_subscription.assert_not_called()

    def test_plan_summary_and_detail_must_both_pass(self):
        for plan in (self.summary, self.detail):
            for key, bad in [
                ("arn", "another"), ("planFamily", "other"), ("planTier", "PRO"),
                ("status", "PENDING_APPROVAL"), ("resourceArns", [self.dist_arn]),
                ("resourceArns", [self.dist_arn, self.acl_arn, "extra"]),
                ("scheduledChange", {"changeType": "CANCEL"}), ("pendingChange", {}),
            ]:
                self.pricing.list_subscriptions.side_effect = [{"subscriptionSummaries": [self.summary]}]
                with self.subTest(key=key), patch.dict(plan, {key: bad}), self.assertRaises(edge.Drift):
                    edge.check_plan(self.pricing, {self.dist_arn, self.acl_arn})

    def test_incomplete_inventories_fail_closed(self):
        for page in ({"WebACLs": [], "NextMarker": "loop"}, {"WebACLs": [], "NextMarker": False},
                     {"WebACLs": None}, {}):
            self.regional.list_web_acls.return_value = page
            with self.assertRaises((ValueError, KeyError)):
                edge.web_acls(self.regional, "REGIONAL")
        self.ec2.describe_regions.return_value = {"Regions": []}
        with self.assertRaises(ValueError):
            edge.check_live(self.session)
        self.pricing.list_subscriptions.side_effect = [
            {"subscriptionSummaries": [self.summary, {"resourceArns": self.acl_arn}]}
        ]
        with self.assertRaises(ValueError):
            edge.check_plan(self.pricing, {self.dist_arn, self.acl_arn})

    def test_denied_region_does_not_pass_or_leak_details(self):
        self.regional.list_web_acls.side_effect = PermissionError("private regional response")
        sdk = Mock()
        sdk.Session.return_value = self.session
        with patch.dict(sys.modules, {"boto3": sdk}), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(edge.main(), 2)
        self.assertNotIn("private regional response", err.getvalue())

    def test_cli_exit_codes_and_output_redaction(self):
        sdk = Mock()
        sdk.Session.return_value = self.session
        with patch.dict(sys.modules, {"boto3": sdk}), redirect_stdout(io.StringIO()) as out, \
                redirect_stderr(io.StringIO()) as err:
            self.assertEqual(edge.main(), 0)
            self.sts.get_caller_identity.return_value = {"Account": "000000000000"}
            self.assertEqual(edge.main(), 1)
            self.sts.get_caller_identity.side_effect = PermissionError("private response")
            self.assertEqual(edge.main(), 2)
        for private in ("private response", "000000000000", edge.DISTRIBUTION_ID, "arn:", "acl-id"):
            self.assertNotIn(private, out.getvalue() + err.getvalue())
