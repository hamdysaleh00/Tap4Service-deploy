# Verification status, residual limits, cleanup and rollback

A public controller does not by itself equal the old protections. This page says what is verified,
how, and what is not.

## Verified locally (37 tests, `node --test tests/`; mocked network, no private code, no Cloudflare)
| Control | Evidence |
| --- | --- |
| Only the owner can dispatch, from the controller branch, with matching approval | `evidence.test.mjs` (26 dispatch refusal cases), `workflow.test.mjs`, `cli.test.mjs` |
| Exact repository identity (id and name), CI run, path, event, branch, commit | `evidence.test.mjs`, `preflight.test.mjs` |
| Source is still the branch head; artifact unique, unexpired, digest pinned by the owner | same |
| Source token goes only to the API host, never to the signed URL; unknown hosts refused | `preflight.test.mjs` |
| Failure of any evidence step fails closed with a fixed reason; no evidence file on failure | `preflight.test.mjs` |
| Evidence file, extracted artifact, checkout head and policy modules cannot change between steps | `guards.test.mjs` |
| Dry run cannot hold deployment credentials; real run needs explicit authorization; source token must be absent | `guards.test.mjs`, `workflow.test.mjs` |
| Triggers, permissions, pinned actions, credential placement, no shell interpolation | `workflow.test.mjs` |
| Logs: allowlisted keys, redaction, Wrangler summary only | `log-audit.test.mjs`, `cli.test.mjs` |
| Repository settings audit (17 controls); unreadable counts as failed | `log-audit.test.mjs` |
Mutation check: adding a `pull_request` trigger, a Cloudflare secret in the dry-run step, and removing two guards made 5 tests fail; the files were restored and all 37 pass.

## Not verified until the repository exists (each is part of the rehearsal or the audit)
1. A fine-grained token can read the private repo's runs, branch and artifact, and can check out the commit; the artifact `digest` field is present; the API redirects to an allowlisted host.
2. The settings API endpoints in `OWNER_APPROVAL_BATCH.md` accept the bodies as written (notably fork-PR approval and `can_admins_bypass`). The audit reports any control it cannot read as failed.
3. GitHub masks the multi-line JSON secrets in all logs; `wrangler deploy --dry-run` runs with no credential and no network on the runner; `npm ci --ignore-scripts` is sufficient for the policy modules and Wrangler.
4. `controller/promote.mjs` has never executed against the real source modules. It follows `scripts/promote-release.mjs` (pinned hash `29b00cb8…`) and calls the unchanged private policy functions; behavior parity is by inspection until the rehearsal and a full dry run.
5. A real deployment, probes, secret delivery and migrations through the controller.

## Residual limits
- **The token is powerful.** It reads all private source and reports. It lives only in the `staging` environment, whose secrets are released only to a run on the controller branch and approved by the owner. Anyone who can push to that branch **and** approve the run could exfiltrate it. The ruleset blocks force-pushes and deletion, not an ordinary commit by the owner's credential. Agents that share the owner's git credential remain able to push and, because `prevent_self_review` is off by the accepted exception, to approve their own run. Use separate, narrower credentials for agents.
- **Source code executes on the runner** that also holds the Cloudflare token during a real run (as before). Pinned policy modules, lifecycle scripts off and a minimal child environment reduce, not remove, that exposure.
- **Public logs** show reason codes, the commit SHA, the phase and a few Wrangler lines (worker name, version id). The commit SHA of a private commit is not secret.
- **History already published stays published.** Privacy covers new commits only.
- **No independent review** of this controller exists yet; Codex can provide one.
- Pins must be re-reviewed for every candidate; a mismatch refuses the run (intended).
- Production is not supported; the controller refuses everything except the first staging pilot.

## Cleanup
- Runner state (evidence, extracted artifact, rendered config, staged secrets) lives in the ephemeral runner temp directory; the controller also removes its working directory and the secret file on exit.
- After a rehearsal or run: optionally delete the run (`gh run delete <id> --repo R`); the log holds only allowlisted lines.
- After the pilot: delete `SOURCE_READ_TOKEN` (`gh secret delete SOURCE_READ_TOKEN --env staging --repo R`) and revoke the PAT in GitHub settings; set `RELEASE_DEPLOYMENTS_ENABLED=false`; revoke the Cloudflare CI token.

## Rollback
- **Disable at once:** `gh workflow disable deploy.yml --repo R`; set `RELEASE_DEPLOYMENTS_ENABLED=false`; delete the three deployment secrets and `SOURCE_READ_TOKEN`; revoke the tokens. Suspected leak: revoke first, rotate, then delete runs.
- **Remove the controller:** delete the repository. The source repository needs no change (visibility is not reverted; a republish would not undo exposure).
- **Deployment rollback is forward-only.** There is no earlier Worker version to restore on the first deployment, and a Durable Object migration cannot be applied backwards. Containment is deleting the Worker and its four Custom Domains under a separate cleanup approval; D1, R2 and queues are untouched. Verified on 3 Dec for the two disposable probe Workers: `wrangler delete <name> --force` removed the Worker and left 0 Durable Object namespaces. Not verified for the real multi-binding Worker, its Custom Domain records or certificates.
- A failed phase leaves the previous phase running; do not redeploy an older profile over a newer migration.
