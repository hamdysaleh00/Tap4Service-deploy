// Pure verification of dispatch, repository, CI run, branch head and artifact evidence.
// Every check fails closed with a fixed reason code; nothing from the network or the
// private repository is ever copied into an error message.
import {createHash} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {
  CI_WORKFLOW_PATH, CONTROLLER_REF, CONTROLLER_REPO, OWNER, PHASES, SOURCE_BRANCH, SOURCE_REPO, SOURCE_REPO_ID, MAX_ARTIFACT_BYTES,
} from './policy.mjs';

export class Refusal extends Error {
  constructor(code) { super(code); this.name = 'Refusal'; this.code = code; }
}
const need = (ok, code) => { if (!ok) throw new Refusal(code); };
const SHA = /^[a-f0-9]{40}$/, HEX64 = /^[a-f0-9]{64}$/, ID = /^[1-9]\d{0,14}$/;
export const sha256 = data => createHash('sha256').update(data).digest('hex');

// The dispatch itself: who, where, from which ref, with consistent inputs.
export function checkDispatch(env) {
  need(env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'dispatch.event');
  need(env.GITHUB_REPOSITORY === CONTROLLER_REPO, 'dispatch.repository');
  need(env.GITHUB_REF === CONTROLLER_REF, 'dispatch.ref');
  need(env.GITHUB_ACTOR === OWNER && env.GITHUB_TRIGGERING_ACTOR === OWNER, 'dispatch.actor');
  need(SHA.test(env.RELEASE_SOURCE || ''), 'input.source_sha');
  need(env.DEPLOY_APPROVED_SHA === env.RELEASE_SOURCE, 'input.approve_sha');
  need(ID.test(env.CANDIDATE_RUN_ID || ''), 'input.run_id');
  need(HEX64.test(env.ARTIFACT_SHA256 || ''), 'input.artifact_sha256');
  need(PHASES.includes(env.PILOT_PHASE), 'input.phase');
  need(env.DRY_RUN === 'true' || env.DRY_RUN === 'false', 'input.dry_run'); // anything else is refused, never read as "false"
  return {source: env.RELEASE_SOURCE, runId: env.CANDIDATE_RUN_ID, artifactSha256: env.ARTIFACT_SHA256, phase: env.PILOT_PHASE, dryRun: env.DRY_RUN === 'true'};
}

export function checkRepo(repo) {
  need(repo?.id === SOURCE_REPO_ID && repo.full_name === SOURCE_REPO, 'repo.identity');
}

// Only a successful Release checks run of the source repository, on the integration
// branch, for exactly this commit, can be a candidate.
export function checkRun(run, {source, runId}) {
  need(String(run?.id) === String(runId), 'run.id');
  need(run.status === 'completed' && run.conclusion === 'success', 'run.conclusion');
  need(run.head_sha === source, 'run.head_sha');
  need(run.path === CI_WORKFLOW_PATH, 'run.path');
  need(['push', 'workflow_dispatch'].includes(run.event), 'run.event');
  need(run.head_branch === SOURCE_BRANCH, 'run.branch');
  need(run.repository?.id === SOURCE_REPO_ID && run.head_repository?.id === SOURCE_REPO_ID, 'run.repository_id');
  need(run.head_repository.full_name === SOURCE_REPO, 'run.repository');
  // The snapshot kept as evidence; its shape is also what the source release policy reads.
  return {id: run.id, status: run.status, conclusion: run.conclusion, head_sha: run.head_sha, path: run.path, event: run.event, head_branch: run.head_branch,
    repository: {id: run.repository.id}, head_repository: {id: run.head_repository.id, full_name: run.head_repository.full_name}};
}

// The source must still be the head of the integration branch (stricter than ancestry).
export function checkBranch(branch, {source}) {
  need(branch?.name === SOURCE_BRANCH && branch.commit?.sha === source, 'branch.head');
}

// Exactly one unexpired artifact named for this commit, from this run, whose API digest
// equals the digest the owner pinned in the dispatch.
export function checkArtifact(list, {source, runId, artifactSha256}) {
  const found = (list?.artifacts || []).filter(a => a.name === 'candidate-' + source);
  need(found.length === 1, 'artifact.count');
  const [artifact] = found;
  need(artifact.expired === false && Number.isInteger(artifact.id) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= MAX_ARTIFACT_BYTES, 'artifact.state');
  need(String(artifact.workflow_run?.id) === String(runId) && artifact.workflow_run.head_sha === source, 'artifact.run');
  need(artifact.digest === 'sha256:' + artifactSha256, 'artifact.digest');
  return {name: artifact.name, id: artifact.id, size_in_bytes: artifact.size_in_bytes, expired: false, digest: artifact.digest, workflow_run: {id: artifact.workflow_run.id, head_sha: artifact.workflow_run.head_sha}};
}
export function checkZip(bytes, {artifactSha256}) {
  need(bytes.length > 0 && bytes.length <= MAX_ARTIFACT_BYTES, 'zip.size');
  need(sha256(bytes) === artifactSha256, 'zip.digest');
}

// A digest of a directory tree: sorted relative paths and file hashes.
export async function treeDigest(dir) {
  const files = (await readdir(dir, {recursive: true, withFileTypes: true})).filter(e => e.isFile())
    .map(e => path.join(e.parentPath ?? e.path, e.name)).map(p => path.relative(dir, p).split(path.sep).join('/')).sort();
  const hash = createHash('sha256');
  for (const file of files) hash.update(file + '\0' + sha256(await readFile(path.join(dir, file))) + '\n');
  return hash.digest('hex');
}
