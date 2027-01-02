# Portfolio assistant on CloudFront Free

Keep the deployed distribution for `ai.lynxpardelle.com`, its original global web ACL,
and the active CloudFront Free subscription covering both. The only rule is ViewerRate
at priority 1, blocking by IP at 60 requests per 300 seconds. The viewer address,
HTTPS, signed Lambda origin and restricted URL remain necessary.

## Checks

- The existing **CDK validate** job runs Node and Python regression tests and inspects
  every stage in the synthesized assembly. PR tests use no AWS credentials.
  Branches owning AssistantEdge must synthesize it with both assistant flags enabled.
  Older branches managing the other stacks cannot introduce WAF or plan resources.
- For manual and automatic deployments the live audit runs first. The deploy job
  synthesizes with the release settings, verifies that exact assembly before assuming
  the deploy role and passes it to CDK with `--app cdk.out`. A separate audit runs
  after success or failure. A post-check reports drift and cannot roll back changes.
- Pushes limited to these checks, their documentation and the listed workflows
  run validation without deploying. The live audit also runs daily on the default
  branch and can be run manually from an authorized branch.
- The audit uses short-lived OIDC credentials via `PORTFOLIO_EDGE_AUDIT_ROLE_ARN`.
  Only read access to inventory, the current web ACL, distribution, origin access
  control and subscriptions is needed. Never substitute a deployment role.
  A missing permission or an incomplete inventory fails the job.
- Deployment permissions in AWS are a separate control. Treat a denied plan change,
  ACL creation or attempted replacement as a stopped release. Investigate before
  retrying. Do not remove protections or update identity fingerprints to clear a check.

## Local checks

Run `npm ci`, `npm test` and `python3 -B -m unittest discover -s test -p test_edge_live.py`.
Use the branch's CDK validation workflow for packaging and synthesis. Run
`node scripts/verify-edge.cjs` on the resulting assembly, adding `--require-edge`
on branches managing the assistant. The `--non-production` mode is only for dev
and test deploys that omit the production edge stack.

For authenticated read-only verification run `python scripts/edge_live.py` with
the SDK version in the audit workflow. Exit 1 means drift and 2 means verification
could not finish. Check AWS inventory, enabled regions, recent changes and the
last successful deployment before releasing again. Verify both blog languages.
Never promote an older API build over the live assistant to repair a failed audit.
