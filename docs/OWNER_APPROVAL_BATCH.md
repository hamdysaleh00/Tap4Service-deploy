# Owner approval batch and configuration steps

Nothing below has been done. Each batch is a separate approval; none authorizes deployment, clearing
the financial hold, a Cloudflare change or spending. All steps cost $0. `R` = `hamdysaleh00/Tap4Service-deploy`.

## Batch C1 – create the controller and apply its settings (one approval)
Exact action: create the **public** repository `R` (issues and wiki off), push **only** this repository's
contents (no application code), apply the settings below, and run the read-only audit.

1. Review the contents locally first (`work/tap4service-deploy-controller`). Check that no resource ID, domain or credential is present: the only identities are the owner login/id and the two repository names. Having Codex review it adds an independent reviewer.
2. Create and push:
   ```
   gh repo create hamdysaleh00/Tap4Service-deploy --public --disable-issues --disable-wiki --description "Deployment controller. No application code."
   git remote add origin https://github.com/hamdysaleh00/Tap4Service-deploy.git
   git push -u origin integration/tap4service-v1      # the default branch is deliberately named like the source branch
   ```
3. Settings (each is one `gh api` call; bodies are exact):
   - Allowed actions, pinned: `PUT repos/R/actions/permissions` `{"enabled":true,"allowed_actions":"selected"}`, then `PUT repos/R/actions/permissions/selected-actions` `{"github_owned_allowed":false,"verified_allowed":false,"patterns_allowed":["actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1","actions/setup-node@6044e13b5dc448c55e2357c09f80417699197238"]}`
   - Read-only workflow token: `PUT repos/R/actions/permissions/workflow` `{"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}`
   - Outside contributors need approval: `PUT repos/R/actions/permissions/fork-pr-contributor-approval` `{"approval_policy":"all_external_contributors"}`
   - Environment: `PUT repos/R/environments/staging` `{"reviewers":[{"type":"User","id":357128652}],"prevent_self_review":false,"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}` then `POST repos/R/environments/staging/deployment-branch-policies` `{"name":"integration/tap4service-v1","type":"branch"}`. `prevent_self_review:false` is the already-accepted single-maintainer staging exception.
   - Variable (not secret): `RELEASE_DEPLOYMENTS_ENABLED=false` on the environment.
   - Ruleset: `POST repos/R/rulesets` `{"name":"protect-controller","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"rules":[{"type":"deletion"},{"type":"non_fast_forward"}],"bypass_actors":[]}`
   - Secret scanning and push protection: `PATCH repos/R` `{"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}}}`
   - Do not add collaborators, deploy keys, webhooks, Pages or repository-level secrets.
4. Verify: `AUDIT_TOKEN=$(gh auth token) node controller/audit-settings.mjs` must print 17 PASS lines. It issues GET requests only and prints no values. Any FAIL, or a setting the API will not return, blocks C2.

## Batch C2 – the source read token (one approval, owner creates it privately)
Create a **fine-grained** personal access token: resource owner `hamdysaleh00`, **only** repository `Tap4Service`, permissions Metadata (read), Contents (read), Actions (read), nothing else, expiry 30 days. Store it directly as an **environment** secret (never a repository secret, never on a command line, never pasted into chat):
`gh secret set SOURCE_READ_TOKEN --env staging --repo hamdysaleh00/Tap4Service-deploy` and paste at the prompt. Re-run the audit; it must still pass (it checks that no repository-level secrets exist and that the environment holds only known names).

## Batch C3 – make `Tap4Service` private (one approval)
`gh repo edit hamdysaleh00/Tap4Service --visibility private --accept-visibility-change-consequences`.
Consequences to accept: history already published stays exposed in clones and caches; the source repo's `staging` environment, secrets and its own `promote.yml` become inert (they are no longer used); Actions runs there consume the account's allowance (a `Release checks` run is at most about 40 minutes); forks detach. Do this **before** any commit of the Durable Object candidate is pushed. Afterwards verify `private: true` and that the PAT still reads it.

## Batch C4 – rehearsal (one approval, no deployment)
Dispatch `Controlled staging promotion` with `dry_run: true`, phase `transport`, against the existing successful run `46201571101` for source `6f2e8f6945043878c4f6594c3caf57b3715470d9` (the current integration head). Take the artifact digest from `GET /repos/hamdysaleh00/Tap4Service/actions/runs/46201571101/artifacts` (`candidate-6f2e8f69…`, unless expired).
Expected, and a pass of the rehearsal: preflight succeeds (repository, run, branch head, artifact, digest, extraction), then the run is **refused with `pins.mismatch`** because the pins describe the Durable Object candidate. The run may instead stop earlier at `dependency audit failed` if the older lockfile has advisories published since; that is also a correct fail-closed outcome but exercises less of the chain, so report it. Anything else (a different refusal, a token or path in the log, a deployment step running) is a defect to fix before any real run. The log must contain only reason codes and allowlisted lines.

## Per-release steps after Codex qualifies the exact candidate
1. Push the candidate to the **private** `Tap4Service` integration branch (separate approval); wait for `Release checks`; record the run id and the artifact `digest`.
2. In a checkout of that commit: `node controller/pins.mjs print <checkout>`; review each changed hash against the source diff; commit the new `controller/pins.json` here (the commit is the review record).
3. Create the release records as environment **secrets** (names fixed): `RELEASE_TOPOLOGIES_JSON`, `FIRST_DEPLOYMENT_INVENTORY_JSON` (must list `tap4service-landing` and `tap4service.org`), `MIGRATION_REVIEW_JSON`, `FINANCIAL_RELEASE_REVIEW_JSON` (this is the financial hold decision, yours alone), `STAGING_SINGLE_MAINTAINER_EXCEPTION_JSON` (at most 24 h, before 2026-12-24T22:00:00Z). Then `CLOUDFLARE_API_TOKEN`, `STAGING_WORKER_SECRETS_JSON`, `OPS_HEALTH_TOKEN`.
4. Dry run with the real records (must pass every guard and compile), then the earlier approval batches B2–B4 as real dispatches (`dry_run: false`, `RELEASE_DEPLOYMENTS_ENABLED=true` set only for the run window).

## Minimum before the first rehearsal
C1, C2 and C4 (C3 can follow, but must precede any push of new commits). Owner actions that cannot be delegated: create the repository, create and store the PAT, approve each environment prompt, flip visibility.
