import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {CONTROLLER_REF, CONTROLLER_REPO, OWNER, SOURCE_BRANCH, SOURCE_REPO, SOURCE_REPO_ID} from '../controller/policy.mjs';
import {Refusal} from '../controller/evidence.mjs';

export const SHA = 'a'.repeat(40), OTHER_SHA = 'b'.repeat(40), RUN_ID = '4242';
export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const tmp = prefix => mkdtemp(path.join(os.tmpdir(), prefix));

export const goodEnv = (over = {}) => ({
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: CONTROLLER_REPO, GITHUB_REF: CONTROLLER_REF, GITHUB_ACTOR: OWNER, GITHUB_TRIGGERING_ACTOR: OWNER,
  RELEASE_SOURCE: SHA, DEPLOY_APPROVED_SHA: SHA, CANDIDATE_RUN_ID: RUN_ID, ARTIFACT_SHA256: 'c'.repeat(64), PILOT_PHASE: 'transport', DRY_RUN: 'true', ...over,
});
export const goodRepo = () => ({id: SOURCE_REPO_ID, full_name: SOURCE_REPO, private: true});
export const goodRun = (over = {}) => ({
  id: Number(RUN_ID), status: 'completed', conclusion: 'success', head_sha: SHA, path: '.github/workflows/ci.yml', event: 'push', head_branch: SOURCE_BRANCH,
  repository: {id: SOURCE_REPO_ID}, head_repository: {id: SOURCE_REPO_ID, full_name: SOURCE_REPO}, ...over,
});
export const goodBranch = (over = {}) => ({name: SOURCE_BRANCH, commit: {sha: SHA}, ...over});
export const goodArtifact = (digest = 'c'.repeat(64), over = {}) => ({
  name: 'candidate-' + SHA, id: 777, size_in_bytes: 1234, expired: false, digest: 'sha256:' + digest, workflow_run: {id: Number(RUN_ID), head_sha: SHA}, ...over,
});

export async function refuses(fn, code) {
  await assert.rejects(async () => fn(), error => {
    assert(error instanceof Refusal, 'expected a Refusal, got ' + error?.constructor?.name + ': ' + error?.message);
    if (code) assert.equal(error.code, code);
    return true;
  });
}

// A mock GitHub: records every request so tests can assert where the token went.
export function mockGitHub({repo = goodRepo(), run = goodRun(), branch = goodBranch(), artifacts = [goodArtifact(sha256(Buffer.from('zip-bytes')))], zip = Buffer.from('zip-bytes'), redirect = 'https://productionresultssa1.blob.core.windows.net/x/y', statuses = {}} = {}) {
  const requests = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    requests.push({host: u.hostname, path: u.pathname + u.search, auth: new Headers(options.headers || {}).has('authorization'), redirect: options.redirect});
    for (const [fragment, status] of Object.entries(statuses)) if (u.pathname.includes(fragment)) return new Response('{}', {status});
    if (u.hostname !== 'api.github.com') return new Response(zip, {status: 200});
    const p = u.pathname.replace('/repos/' + SOURCE_REPO, '');
    if (p === '') return json(repo);
    if (p.startsWith('/actions/runs/') && p.endsWith('/artifacts')) return json({artifacts});
    if (p.startsWith('/actions/runs/')) return json(run);
    if (p.startsWith('/branches/')) return json(branch);
    if (p.includes('/zip')) return new Response(null, {status: 302, headers: {location: redirect}});
    return new Response('{}', {status: 404});
  };
  return {fetchImpl, requests};
}
export async function writeTree(dir, files) {
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(dir, name)), {recursive: true}); await writeFile(path.join(dir, name), text); }
}
