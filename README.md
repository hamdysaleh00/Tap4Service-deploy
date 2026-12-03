# Tap4Service deployment controller

A small public repository that promotes **privately stored** Tap4Service release candidates to the
first-staging Cloudflare deployment. It contains no application source, no reports and no
credentials. The application repository stays private; this one holds the protected environment
that GitHub Free only offers on public repositories.

**Status: prepared locally, not published, not rehearsed. Nothing here has deployed anything.**
Financial deployment hold ACTIVE; staging NO-GO.

## What a run does
1. **Dispatch gate** (workflow `if`, repeated in code): manual dispatch only, from this repository's
   `integration/tap4service-v1` branch, by `hamdysaleh00`, with `approve_sha == source_sha`.
   The `staging` environment then requires the owner's approval click.
2. **Evidence** (`controller/preflight.mjs`, before any private code exists on the runner, with a
   read-only token): source repository id and name; a successful `Release checks` run for exactly
   `source_sha`, from `.github/workflows/ci.yml`, on the integration branch; `source_sha` is still the
   branch head; exactly one unexpired `candidate-<sha>` artifact whose API digest equals the
   `artifact_sha256` the owner pinned; the downloaded zip hashes to that digest. The signed download
   URL is checked against an allowlist and never receives the token.
3. **Source checkout** of exactly that commit, then dependency install with lifecycle scripts disabled.
4. **Guards** (`controller/guards.mjs`): evidence file and extracted artifact are byte-identical to
   preflight's, the checkout is exactly the verified commit, no source token is present, and the
   policy-critical modules of the source (`controller/pins.json`) are exactly the reviewed ones.
5. **Policy** (`controller/promote.mjs`): the source's own `releasePolicy`, release-config, pilot
   account policy, financial-review ancestry, migration review and secret staging run unchanged.
   Protected-environment facts come from this repository's `staging` environment.
6. **Dry run (default)** compiles with `wrangler deploy --dry-run` and has **no Cloudflare credential,
   no secret bundle and no network**. A real run needs `dry_run: false`, `RELEASE_DEPLOYMENTS_ENABLED=true`
   and the Cloudflare token, which exist only in the separate real-deployment step.

Output is allowlisted (`controller/log.mjs`): fixed reason codes, commit SHA, phase, and a few Wrangler
summary lines. Release records are stored as **secrets** (masked), not variables.

## Files
`controller/` scripts and pins; `tests/` 37 tests; `.github/workflows/deploy.yml` and `test.yml`;
`docs/OWNER_APPROVAL_BATCH.md` (exact approvals and configuration); `docs/OPERATIONS.md` (verification
status, residual limits, cleanup and rollback).

Run the tests with `node --test tests/` (no dependencies, no network).
