import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {preflight} from '../controller/preflight.mjs';
import {SHA, OTHER_SHA, goodArtifact, goodBranch, goodEnv, goodRepo, goodRun, mockGitHub, refuses, sha256, tmp, writeTree} from './helpers.mjs';

const ZIP = Buffer.from('zip-bytes'), TOKEN = 'github_pat_' + 'x'.repeat(40);
const env = (over = {}) => goodEnv({SOURCE_READ_TOKEN: TOKEN, ARTIFACT_SHA256: sha256(ZIP), ...over});
// Writes a candidate tree instead of invoking unzip.
const extract = async (file, dir) => { assert(file.endsWith('candidate.zip')); await writeTree(dir, {'manifest.json': '{"format":1}', 'dist/server/index.js': 'x'}); };
const run = async (mock, e = env()) => preflight({env: e, fetchImpl: mock.fetchImpl, extract, outDir: await tmp('pre-')});

test('positive: verified evidence is written, hashed and the tree extracted', async () => {
  const mock = mockGitHub();
  const out = await tmp('pre-ok-');
  const result = await preflight({env: env(), fetchImpl: mock.fetchImpl, extract, outDir: out});
  assert.match(result.evidenceSha256, /^[a-f0-9]{64}$/);
  assert.match(result.candidateTreeSha256, /^[a-f0-9]{64}$/);
  const text = await readFile(path.join(out, 'evidence.json'), 'utf8');
  assert.equal(sha256(text), result.evidenceSha256);
  assert.equal(JSON.parse(text).source, SHA);
  assert(!text.includes(TOKEN), 'the token is never written to evidence');
  assert.equal(JSON.parse(text).run.head_repository.full_name, 'hamdysaleh00/Tap4Service');
});

test('the source token is sent only to the GitHub API host, never to the signed download URL', async () => {
  const mock = mockGitHub();
  await run(mock);
  const api = mock.requests.filter(r => r.host === 'api.github.com'), blob = mock.requests.filter(r => r.host !== 'api.github.com');
  assert(api.length >= 5 && api.every(r => r.auth));
  assert(blob.length === 1 && blob.every(r => r.auth === false));
  assert(mock.requests.find(r => r.path.includes('/zip')).redirect === 'manual', 'the redirect is followed by hand');
  // Only the source repository is queried, plus the artifact host.
  assert(api.every(r => r.path.startsWith('/repos/hamdysaleh00/Tap4Service')));
});

test('negative: every evidence failure fails closed with a fixed reason', async () => {
  const cases = [
    ['repo.identity', {repo: {...goodRepo(), id: 9}}], ['run.conclusion', {run: goodRun({conclusion: 'failure'})}], ['run.head_sha', {run: goodRun({head_sha: OTHER_SHA})}],
    ['run.path', {run: goodRun({path: '.github/workflows/qualification.yml'})}], ['run.branch', {run: goodRun({head_branch: 'candidate/x'})}],
    ['branch.head', {branch: goodBranch({commit: {sha: OTHER_SHA}})}], ['artifact.count', {artifacts: []}], ['artifact.digest', {artifacts: [goodArtifact('d'.repeat(64))]}],
    ['artifact.state', {artifacts: [goodArtifact(sha256(ZIP), {expired: true})]}], ['zip.digest', {zip: Buffer.from('tampered')}],
    ['artifact.host', {redirect: 'https://evil.example/x'}], ['artifact.host', {redirect: 'http://productionresultssa1.blob.core.windows.net/x'}], ['artifact.host', {redirect: 'https://blob.core.windows.net.evil.example/x'}],
    ['api.status.404', {statuses: {'/branches/': 404}}], ['api.status.403', {statuses: {'/actions/runs/': 403}}], ['api.status.500', {statuses: {'/artifacts': 500}}],
  ];
  for (const [code, options] of cases) await refuses(() => run(mockGitHub(options)), code);
  const downDir = await tmp('pre-down-');
  await refuses(() => preflight({env: env(), fetchImpl: async () => { throw new Error('network down'); }, extract, outDir: downDir}), 'api.unreachable');
});

test('negative: input and credential preconditions', async () => {
  const mock = mockGitHub();
  await refuses(() => run(mock, env({SOURCE_READ_TOKEN: undefined})), 'token.missing');
  await refuses(() => run(mock, env({SOURCE_READ_TOKEN: 'short'})), 'token.missing');
  await refuses(() => run(mock, env({CLOUDFLARE_API_TOKEN: 'x'})), 'token.scope');
  await refuses(() => run(mock, env({STAGING_WORKER_SECRETS_JSON: '{}'})), 'token.scope');
  await refuses(() => run(mock, env({GITHUB_ACTOR: 'mallory'})), 'dispatch.actor');
  await refuses(() => run(mock, env({DEPLOY_APPROVED_SHA: OTHER_SHA})), 'input.approve_sha');
  assert.equal(mock.requests.length, 0, 'nothing is requested before the dispatch and credentials are valid');
});

test('a failed extraction leaves no evidence file for later steps to trust', async () => {
  const out = await tmp('pre-fail-');
  await refuses(() => preflight({env: env(), fetchImpl: mockGitHub().fetchImpl, extract: async () => { const {Refusal} = await import('../controller/evidence.mjs'); throw new Refusal('artifact.extract'); }, outDir: out}), 'artifact.extract');
  await assert.rejects(() => readFile(path.join(out, 'evidence.json')));
});
