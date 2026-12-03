// Static checks of the workflows. They guard against workflow tampering: any change that adds a
// trigger, widens a permission, moves a credential to the wrong step or interpolates an input
// into a shell fails here and in review.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const deploy = (await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const tests = (await readFile(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const steps = deploy.slice(deploy.indexOf('\n    steps:\n') + 12).split(/\n      - (?=\S)/).map(s => s.replace(/^      - /, ''));
const stepNamed = fragment => { const found = steps.filter(s => s.includes(fragment)); assert.equal(found.length, 1, fragment); return found[0]; };
const comments = text => text.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');

test('the only trigger is a manual dispatch, with a dry run by default', () => {
  const on = deploy.slice(deploy.indexOf('\non:\n') + 1, deploy.indexOf('\npermissions:'));
  assert.deepEqual([...on.matchAll(/^  (\w+):/gm)].map(m => m[1]), ['workflow_dispatch']);
  for (const trigger of ['pull_request', 'pull_request_target', 'push', 'schedule', 'workflow_run', 'issue_comment', 'repository_dispatch', 'release', 'workflow_call'])
    assert(!new RegExp('^\\s+' + trigger + ':', 'm').test(comments(deploy)), trigger);
  assert.match(deploy, /dry_run:\n(?:\s+.*\n)*?\s+default: true/);
  assert.match(deploy, /pilot_phase:[\s\S]*?options: \[acceptance, transport, bootstrap, enrollment, operations\]/);
  assert(!/production/.test(comments(deploy)), 'no production target exists');
});

test('permissions are read-only and tokens are never granted write', () => {
  assert.match(deploy, /^permissions: \{\}$/m);
  assert(!/:\s*write/.test(comments(deploy)));
  const job = deploy.slice(deploy.indexOf('\n    permissions:\n'), deploy.indexOf('\n    steps:'));
  assert.deepEqual([...job.matchAll(/^      (\w+): (\w+)$/gm)].map(m => m[1] + ':' + m[2]), ['contents:read', 'actions:read']);
  assert(!/id-token|secrets: inherit|continue-on-error|upload-artifact|actions\/cache|download-artifact/.test(comments(deploy)));
});

test('the job runs only for the owner, from the controller branch, with matching approval', () => {
  const guard = deploy.slice(deploy.indexOf('    if: >-'), deploy.indexOf('    runs-on:'));
  for (const fragment of ["github.event_name == 'workflow_dispatch'", "github.repository == 'hamdysaleh00/Tap4Service-deploy'", "github.ref == 'refs/heads/integration/tap4service-v1'",
    "github.actor == 'hamdysaleh00'", "github.triggering_actor == 'hamdysaleh00'", 'inputs.approve_sha == inputs.source_sha']) assert(guard.includes(fragment), fragment);
  assert.match(deploy, /^    environment: staging$/m);
  assert.match(deploy, /^    timeout-minutes: \d+$/m);
  assert.match(deploy, /concurrency:\n  group: controlled-staging\n  cancel-in-progress: false/);
});

test('every action is pinned to a full commit SHA and no checkout keeps credentials', () => {
  const uses = [...comments(deploy + tests).matchAll(/uses: (\S+)/g)].map(m => m[1]);
  assert(uses.length >= 5);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/, u);
  for (const file of [deploy, tests]) {
    const checkouts = (file.match(/uses: actions\/checkout@/g) || []).length, persisted = (file.match(/persist-credentials: false/g) || []).length;
    assert.equal(persisted, checkouts);
  }
});

test('the source read token reaches only the evidence step and the source checkout', () => {
  const holders = steps.filter(s => s.includes('SOURCE_READ_TOKEN'));
  assert.equal(holders.length, 2);
  assert(holders.some(s => s.includes('preflight.mjs')));
  assert(holders.some(s => s.includes('repository: hamdysaleh00/Tap4Service') && s.includes('token: ${{ secrets.SOURCE_READ_TOKEN }}')));
  for (const s of steps) if (s.includes('promote.mjs') || s.includes('npm ')) assert(!s.includes('SOURCE_READ_TOKEN'));
  // The source checkout pins the exact verified commit, full history for ancestry checks.
  assert.match(stepNamed('repository: hamdysaleh00/Tap4Service'), /ref: \$\{\{ inputs\.source_sha \}\}[\s\S]*fetch-depth: 0/);
});

test('deployment credentials exist only in the real-deployment step, which a dry run skips', () => {
  const dry = stepNamed('Dry run'), real = stepNamed('Deploy (Cloudflare');
  assert.match(dry, /if: \$\{\{ inputs\.dry_run \}\}/);
  assert.match(real, /if: \$\{\{ !inputs\.dry_run \}\}/);
  for (const name of ['CLOUDFLARE_API_TOKEN', 'STAGING_WORKER_SECRETS_JSON', 'OPS_HEALTH_TOKEN', 'SMOKE_FIXTURES_JSON', 'RELEASE_DEPLOYMENTS_ENABLED']) {
    assert(real.includes(name), name);
    for (const s of steps) if (s !== real) assert(!s.includes(name), name + ' leaked into another step');
  }
  assert(dry.includes("DRY_RUN: 'true'") && real.includes("DRY_RUN: 'false'"));
  assert(!/secrets\.(CLOUDFLARE|STAGING_WORKER|OPS_HEALTH|SMOKE)/.test(dry + stepNamed('preflight.mjs')));
});

test('no workflow input or secret is interpolated into a shell command', () => {
  for (const s of steps) {
    const run = s.match(/\n {8}run: (.*(?:\n {10}.*)*)/)?.[1] ?? '';
    assert(!run.includes('${{'), 'interpolation in a run block: ' + run.slice(0, 60));
  }
  // Inputs reach scripts through env, where the script validates them.
  assert.match(stepNamed('preflight.mjs'), /RELEASE_SOURCE: \$\{\{ inputs\.source_sha \}\}/);
});

test('private dependencies are installed without lifecycle scripts, before the credential step, and audited quietly', () => {
  const install = stepNamed('npm ci');
  assert.match(install, /npm ci --ignore-scripts/);
  assert(install.indexOf('npm ci') < install.indexOf('npm audit'));
  assert(steps.indexOf(install) < steps.indexOf(stepNamed('Dry run')) && steps.indexOf(stepNamed('preflight.mjs')) < steps.indexOf(install));
  assert.match(install, /npm audit --audit-level=low > \/dev\/null/);
});

test('the controller test workflow has no secrets, no deployment and no privileged trigger', () => {
  assert(!/secrets\./.test(comments(tests)) && !/environment:/.test(comments(tests)));
  assert(!/pull_request_target|workflow_run|schedule:/.test(comments(tests)));
  assert.match(tests, /^permissions:\n  contents: read$/m);
});
