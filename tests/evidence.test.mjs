import test from 'node:test';
import assert from 'node:assert/strict';
import {checkArtifact, checkBranch, checkDispatch, checkRepo, checkRun, checkZip, treeDigest} from '../controller/evidence.mjs';
import {SHA, OTHER_SHA, RUN_ID, goodArtifact, goodBranch, goodEnv, goodRepo, goodRun, refuses, sha256, tmp, writeTree} from './helpers.mjs';

const input = {source: SHA, runId: RUN_ID, artifactSha256: 'c'.repeat(64)};

test('dispatch: the owner dispatching from the controller branch with consistent inputs is accepted', () => {
  assert.deepEqual(checkDispatch(goodEnv()), {source: SHA, runId: RUN_ID, artifactSha256: 'c'.repeat(64), phase: 'transport', dryRun: true});
  assert.equal(checkDispatch(goodEnv({DRY_RUN: 'false'})).dryRun, false);
});

test('dispatch: every unauthorized or inconsistent dispatch is refused', async () => {
  const bad = [
    ['dispatch.event', {GITHUB_EVENT_NAME: 'push'}], ['dispatch.event', {GITHUB_EVENT_NAME: 'pull_request_target'}], ['dispatch.event', {GITHUB_EVENT_NAME: 'schedule'}],
    ['dispatch.repository', {GITHUB_REPOSITORY: 'someone/Tap4Service-deploy'}], ['dispatch.repository', {GITHUB_REPOSITORY: 'hamdysaleh00/Tap4Service'}],
    ['dispatch.ref', {GITHUB_REF: 'refs/heads/main'}], ['dispatch.ref', {GITHUB_REF: 'refs/pull/1/merge'}], ['dispatch.ref', {GITHUB_REF: 'refs/tags/v1.0.0'}],
    ['dispatch.actor', {GITHUB_ACTOR: 'mallory'}], ['dispatch.actor', {GITHUB_TRIGGERING_ACTOR: 'mallory'}], ['dispatch.actor', {GITHUB_ACTOR: 'dependabot[bot]'}],
    ['input.source_sha', {RELEASE_SOURCE: 'main', DEPLOY_APPROVED_SHA: 'main'}], ['input.source_sha', {RELEASE_SOURCE: SHA.slice(0, 39), DEPLOY_APPROVED_SHA: SHA.slice(0, 39)}],
    ['input.source_sha', {RELEASE_SOURCE: SHA.toUpperCase(), DEPLOY_APPROVED_SHA: SHA.toUpperCase()}],
    ['input.approve_sha', {DEPLOY_APPROVED_SHA: OTHER_SHA}], ['input.approve_sha', {DEPLOY_APPROVED_SHA: ''}],
    ['input.run_id', {CANDIDATE_RUN_ID: '0'}], ['input.run_id', {CANDIDATE_RUN_ID: '12a'}], ['input.run_id', {CANDIDATE_RUN_ID: ''}],
    ['input.artifact_sha256', {ARTIFACT_SHA256: 'c'.repeat(63)}], ['input.artifact_sha256', {ARTIFACT_SHA256: ''}],
    ['input.phase', {PILOT_PHASE: 'production'}], ['input.phase', {PILOT_PHASE: ''}],
    ['input.dry_run', {DRY_RUN: ''}], ['input.dry_run', {DRY_RUN: 'False'}], ['input.dry_run', {DRY_RUN: undefined}],
  ];
  for (const [code, over] of bad) await refuses(() => checkDispatch(goodEnv(over)), code);
});

test('repository identity: exact id and name only', async () => {
  checkRepo(goodRepo());
  for (const bad of [{id: 1}, {full_name: 'hamdysaleh00/tap4service'}, {full_name: 'hamdysaleh00/Tap4Service-qualification'}, undefined, null])
    await refuses(() => checkRepo(bad === undefined || bad === null ? bad : {...goodRepo(), ...bad}), 'repo.identity');
});

test('CI run: only a successful Release checks run of the source repository, integration branch, exact commit', async () => {
  const snapshot = checkRun(goodRun(), input);
  assert.equal(snapshot.head_repository.full_name, 'hamdysaleh00/Tap4Service');
  assert.equal(checkRun(goodRun({event: 'workflow_dispatch'}), input).event, 'workflow_dispatch');
  const bad = [
    ['run.id', {id: 1}], ['run.conclusion', {conclusion: 'failure'}], ['run.conclusion', {conclusion: 'cancelled'}], ['run.conclusion', {conclusion: null, status: 'in_progress'}],
    ['run.conclusion', {status: 'queued'}], ['run.head_sha', {head_sha: OTHER_SHA}], ['run.path', {path: '.github/workflows/qualification.yml'}], ['run.path', {path: '.github/workflows/promote.yml'}],
    ['run.event', {event: 'pull_request'}], ['run.event', {event: 'schedule'}], ['run.branch', {head_branch: 'main'}], ['run.branch', {head_branch: 'feature/x'}],
    ['run.repository_id', {repository: {id: 5}}], ['run.repository_id', {head_repository: {id: 5, full_name: 'hamdysaleh00/Tap4Service'}}],
    ['run.repository', {head_repository: {id: 1460601709, full_name: 'attacker/Tap4Service'}}],
  ];
  for (const [code, over] of bad) await refuses(() => checkRun(goodRun(over), input), code);
  await refuses(() => checkRun(undefined, input), 'run.id');
});

test('branch head: the source must be the exact head of the integration branch', async () => {
  checkBranch(goodBranch(), input);
  await refuses(() => checkBranch(goodBranch({commit: {sha: OTHER_SHA}}), input), 'branch.head');
  await refuses(() => checkBranch(goodBranch({name: 'main'}), input), 'branch.head');
  await refuses(() => checkBranch({}, input), 'branch.head');
});

test('artifact: exactly one unexpired candidate for this commit and run, with the pinned digest', async () => {
  const list = artifacts => ({artifacts});
  assert.equal(checkArtifact(list([goodArtifact()]), input).id, 777);
  const bad = [
    ['artifact.count', list([])], ['artifact.count', list([goodArtifact(), goodArtifact('c'.repeat(64), {id: 778})])], ['artifact.count', list([goodArtifact('c'.repeat(64), {name: 'candidate-' + OTHER_SHA})])],
    ['artifact.count', undefined], ['artifact.state', list([goodArtifact('c'.repeat(64), {expired: true})])], ['artifact.state', list([goodArtifact('c'.repeat(64), {size_in_bytes: 0})])],
    ['artifact.state', list([goodArtifact('c'.repeat(64), {size_in_bytes: 10 ** 10})])],
    ['artifact.run', list([goodArtifact('c'.repeat(64), {workflow_run: {id: 1, head_sha: SHA}})])], ['artifact.run', list([goodArtifact('c'.repeat(64), {workflow_run: {id: Number(RUN_ID), head_sha: OTHER_SHA}})])],
    ['artifact.digest', list([goodArtifact('d'.repeat(64))])], ['artifact.digest', list([goodArtifact('c'.repeat(64), {digest: undefined})])],
  ];
  for (const [code, value] of bad) await refuses(() => checkArtifact(value, input), code);
});

test('zip digest and tree digest detect any change', async () => {
  const bytes = Buffer.from('archive');
  checkZip(bytes, {artifactSha256: sha256(bytes)});
  await refuses(() => checkZip(Buffer.from('archivf'), {artifactSha256: sha256(bytes)}), 'zip.digest');
  await refuses(() => checkZip(Buffer.alloc(0), {artifactSha256: sha256(bytes)}), 'zip.size');
  const a = await tmp('tree-a-'), b = await tmp('tree-b-');
  await writeTree(a, {'manifest.json': '{}', 'dist/server/index.js': 'x'});
  await writeTree(b, {'manifest.json': '{}', 'dist/server/index.js': 'x'});
  assert.equal(await treeDigest(a), await treeDigest(b));
  await writeTree(b, {'dist/server/index.js': 'y'});
  assert.notEqual(await treeDigest(a), await treeDigest(b));
  await writeTree(b, {'dist/server/index.js': 'x', 'extra.js': 'z'});
  assert.notEqual(await treeDigest(a), await treeDigest(b));
});
