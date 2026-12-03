import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promoteGuards} from '../controller/guards.mjs';
import {PINNED_FILES, checkPins, computePins} from '../controller/pins.mjs';
import {preflight} from '../controller/preflight.mjs';
import {SHA, OTHER_SHA, goodEnv, mockGitHub, refuses, sha256, tmp, writeTree} from './helpers.mjs';

const ZIP = Buffer.from('zip-bytes');
const extract = async (_file, dir) => writeTree(dir, {'manifest.json': '{"format":1}', 'dist/server/index.js': 'x'});

async function fixture(over = {}) {
  const outDir = await tmp('guard-ev-'), sourceDir = await tmp('guard-src-');
  await writeTree(sourceDir, Object.fromEntries(PINNED_FILES.map(f => [f, 'reviewed content of ' + f + '\r\n'])));
  const pins = {reference: SHA, files: await computePins(sourceDir)};
  const result = await preflight({env: goodEnv({SOURCE_READ_TOKEN: 'github_pat_' + 'x'.repeat(40), ARTIFACT_SHA256: sha256(ZIP)}), fetchImpl: mockGitHub().fetchImpl, extract, outDir});
  const env = goodEnv({
    ARTIFACT_SHA256: sha256(ZIP), EVIDENCE_DIR: outDir, EVIDENCE_SHA256: result.evidenceSha256, CANDIDATE_TREE_SHA256: result.candidateTreeSha256, GITHUB_TOKEN: 'ghs_runnertoken', ...over,
  });
  return {env, sourceDir, pins, outDir, gitHead: () => SHA};
}
const guard = f => promoteGuards({env: f.env, sourceDir: f.sourceDir, pins: f.pins, gitHead: f.gitHead});

test('positive: a dry run with matching evidence, tree, head and pins passes with no deployment credential', async () => {
  const f = await fixture();
  const result = await guard(f);
  assert.equal(result.dryRun, true);
  assert.equal(result.source, SHA);
});

test('positive: a real deployment needs authorization and the Cloudflare credential, and no source token', async () => {
  const f = await fixture({DRY_RUN: 'false', RELEASE_DEPLOYMENTS_ENABLED: 'true', CLOUDFLARE_API_TOKEN: 'cf-token-value-not-real'});
  // The evidence file records the dry-run flag, so a real run needs evidence written for a real run.
  await refuses(() => guard(f), 'evidence.mismatch');
  const real = await fixtureReal();
  assert.equal((await guard(real)).dryRun, false);
});
async function fixtureReal(over = {}) {
  const outDir = await tmp('guard-real-'), sourceDir = await tmp('guard-src-real-');
  await writeTree(sourceDir, Object.fromEntries(PINNED_FILES.map(f => [f, 'reviewed content of ' + f + '\n'])));
  const pins = {reference: SHA, files: await computePins(sourceDir)};
  const base = goodEnv({DRY_RUN: 'false', SOURCE_READ_TOKEN: 'github_pat_' + 'x'.repeat(40), ARTIFACT_SHA256: sha256(ZIP)});
  const result = await preflight({env: base, fetchImpl: mockGitHub().fetchImpl, extract, outDir});
  const env = goodEnv({DRY_RUN: 'false', ARTIFACT_SHA256: sha256(ZIP), EVIDENCE_DIR: outDir, EVIDENCE_SHA256: result.evidenceSha256, CANDIDATE_TREE_SHA256: result.candidateTreeSha256,
    GITHUB_TOKEN: 'ghs_runnertoken', RELEASE_DEPLOYMENTS_ENABLED: 'true', CLOUDFLARE_API_TOKEN: 'cf-token-value-not-real', ...over});
  return {env, sourceDir, pins, outDir, gitHead: () => SHA};
}

test('credential separation is enforced by the process', async () => {
  await refuses(async () => guard(await fixture({SOURCE_READ_TOKEN: 'github_pat_' + 'y'.repeat(40)})), 'token.source_present');
  await refuses(async () => guard(await fixture({GH_TOKEN: 'ghs_x'})), 'token.source_present');
  // A dry run never receives deployment credentials, whatever the workflow does.
  await refuses(async () => guard(await fixture({CLOUDFLARE_API_TOKEN: 'cf'})), 'dryrun.credentials');
  await refuses(async () => guard(await fixture({STAGING_WORKER_SECRETS_JSON: '{}'})), 'dryrun.credentials');
  await refuses(async () => guard(await fixture({OPS_HEALTH_TOKEN: 'h'.repeat(40)})), 'dryrun.credentials');
  // A real run needs explicit authorization, the token and the runner token.
  for (const over of [{RELEASE_DEPLOYMENTS_ENABLED: 'false'}, {RELEASE_DEPLOYMENTS_ENABLED: undefined}, {CLOUDFLARE_API_TOKEN: undefined}, {GITHUB_TOKEN: undefined}])
    await refuses(async () => guard(await fixtureReal(over)), 'deploy.authorization');
});

test('evidence and artifact tampering after preflight is detected', async () => {
  let f = await fixture();
  await writeFile(path.join(f.outDir, 'evidence.json'), (await readFile(path.join(f.outDir, 'evidence.json'), 'utf8')).replace('transport', 'operations'));
  await refuses(() => guard(f), 'evidence.tampered');
  f = await fixture();
  await writeFile(path.join(f.outDir, 'candidate', 'dist/server/index.js'), 'malicious');
  await refuses(() => guard(f), 'candidate.tampered');
  f = await fixture();
  await writeFile(path.join(f.outDir, 'candidate', 'extra.js'), 'added');
  await refuses(() => guard(f), 'candidate.tampered');
  f = await fixture({EVIDENCE_SHA256: undefined});
  await refuses(() => guard(f), 'evidence.pointer');
  f = await fixture({EVIDENCE_DIR: path.join(await tmp('nowhere-'), 'missing')});
  await refuses(() => guard(f), 'evidence.missing');
});

test('inputs that differ from the verified evidence are refused', async () => {
  for (const over of [{PILOT_PHASE: 'enrollment'}, {CANDIDATE_RUN_ID: '9999'}, {ARTIFACT_SHA256: 'd'.repeat(64)}]) {
    const f = await fixture(over);
    await assert.rejects(() => guard(f), e => { assert.equal(e.name, 'Refusal'); assert(['evidence.mismatch', 'artifact.digest', 'run.id'].includes(e.code), e.code); return true; });
  }
  // A different commit than the one verified, even if approve_sha agrees with it.
  await refuses(async () => guard(await fixture({RELEASE_SOURCE: OTHER_SHA, DEPLOY_APPROVED_SHA: OTHER_SHA})), 'evidence.mismatch');
});

test('the checked-out commit must be exactly the verified one', async () => {
  const f = await fixture();
  await refuses(() => promoteGuards({env: f.env, sourceDir: f.sourceDir, pins: f.pins, gitHead: () => OTHER_SHA}), 'source.head');
  await refuses(() => promoteGuards({env: f.env, sourceDir: f.sourceDir, pins: f.pins, gitHead: () => ''}), 'source.head');
});

test('pinned release modules: any change, addition, removal or malformed pin set is refused', async () => {
  const f = await fixture();
  await checkPins(f.sourceDir, f.pins);
  await writeFile(path.join(f.sourceDir, 'lib/release-policy.mjs'), 'weakened policy');
  await refuses(() => guard(f), 'pins.mismatch');
  const g = await fixture();
  await refuses(() => checkPins(g.sourceDir, {files: {...g.pins.files, 'lib/extra.mjs': 'a'.repeat(64)}}), 'pins.shape');
  const {['lib/release-policy.mjs']: removed, ...rest} = g.pins.files;
  await refuses(() => checkPins(g.sourceDir, {files: rest}), 'pins.shape');
  await refuses(() => checkPins(g.sourceDir, undefined), 'pins.shape');
  const emptyDir = await tmp('empty-');
  await refuses(() => checkPins(emptyDir, g.pins), 'pins.unreadable');
  // Line endings do not matter, content does.
  const h = await fixture();
  await writeFile(path.join(h.sourceDir, 'scripts/promote-release.mjs'), 'reviewed content of scripts/promote-release.mjs\n');
  await checkPins(h.sourceDir, h.pins);
});

test('the committed pins name exactly the pinned files and are well formed', async () => {
  const pins = JSON.parse(await readFile(new URL('../controller/pins.json', import.meta.url), 'utf8'));
  assert.match(pins.reference, /^[a-f0-9]{40}$/);
  assert.deepEqual(Object.keys(pins.files).sort(), [...PINNED_FILES].sort());
  for (const value of Object.values(pins.files)) assert.match(value, /^[a-f0-9]{64}$/);
});
