// Step 1 of a promotion. Runs BEFORE any private code is checked out or executed, with the
// read-only source token. It verifies the evidence through the GitHub API, downloads the
// candidate artifact and pins its digest, and writes a tamper-evident evidence file.
// Later steps never receive the source token.
import {appendFileSync} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ARTIFACT_HOSTS, SOURCE_BRANCH, SOURCE_REPO} from './policy.mjs';
import {Refusal, checkArtifact, checkBranch, checkDispatch, checkRepo, checkRun, checkZip, sha256, treeDigest} from './evidence.mjs';
import {log} from './log.mjs';

const need = (ok, code) => { if (!ok) throw new Refusal(code); };

export async function preflight({env, fetchImpl = fetch, extract = unzip, outDir}) {
  const input = checkDispatch(env);
  const token = env.SOURCE_READ_TOKEN;
  need(typeof token === 'string' && token.length >= 20, 'token.missing');
  need(!env.CLOUDFLARE_API_TOKEN && !env.STAGING_WORKER_SECRETS_JSON, 'token.scope'); // this step never sees deployment credentials
  const headers = {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tap4service-deploy-controller'};
  const api = async resource => {
    let response;
    try { response = await fetchImpl('https://api.github.com/repos/' + SOURCE_REPO + resource, {headers, signal: AbortSignal.timeout(20000)}); }
    catch { throw new Refusal('api.unreachable'); }
    need(response.ok, 'api.status.' + response.status);
    return response.json();
  };
  checkRepo(await api(''));
  const run = checkRun(await api('/actions/runs/' + input.runId), input);
  checkBranch(await api('/branches/' + encodeURIComponent(SOURCE_BRANCH).replace('%2F', '/')), input);
  const artifact = checkArtifact(await api('/actions/runs/' + input.runId + '/artifacts?per_page=100'), input);

  // Download: the API answers with a redirect to a signed URL. The token is sent only to the API host.
  let first;
  try { first = await fetchImpl('https://api.github.com/repos/' + SOURCE_REPO + '/actions/artifacts/' + artifact.id + '/zip', {headers, redirect: 'manual', signal: AbortSignal.timeout(20000)}); }
  catch { throw new Refusal('artifact.unreachable'); }
  need(first.status === 302, 'artifact.redirect');
  const location = new URL(first.headers.get('location') || 'about:blank');
  need(location.protocol === 'https:' && ARTIFACT_HOSTS.some(host => location.hostname === host || location.hostname.endsWith('.' + host)), 'artifact.host');
  let bytes;
  try { const download = await fetchImpl(location.href, {signal: AbortSignal.timeout(120000)}); need(download.ok, 'artifact.download'); bytes = Buffer.from(await download.arrayBuffer()); }
  catch (error) { throw error instanceof Refusal ? error : new Refusal('artifact.unreachable'); }
  checkZip(bytes, input);

  await rm(outDir, {recursive: true, force: true});
  const candidateDir = path.join(outDir, 'candidate'), zipFile = path.join(outDir, 'candidate.zip');
  await mkdir(candidateDir, {recursive: true});
  await writeFile(zipFile, bytes);
  await extract(zipFile, candidateDir);
  await rm(zipFile);
  const evidence = {version: 1, source: input.source, runId: input.runId, run, artifact, artifactSha256: input.artifactSha256, phase: input.phase, dryRun: input.dryRun};
  const evidenceText = JSON.stringify(evidence);
  await writeFile(path.join(outDir, 'evidence.json'), evidenceText);
  return {evidence, evidenceSha256: sha256(evidenceText), candidateTreeSha256: await treeDigest(candidateDir)};
}

function unzip(file, dir) {
  const result = spawnSync('unzip', ['-q', '-o', file, '-d', dir], {stdio: 'ignore'});
  need(result.status === 0, 'artifact.extract');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const outDir = path.join(process.env.RUNNER_TEMP || '.', 'controller-evidence');
    const result = await preflight({env: process.env, outDir});
    appendFileSync(process.env.GITHUB_OUTPUT, 'evidence_dir=' + outDir + '\nevidence_sha256=' + result.evidenceSha256 + '\ncandidate_tree_sha256=' + result.candidateTreeSha256 + '\n');
    log({event: 'preflight', ok: true, sha: result.evidence.source, phase: result.evidence.phase, dryRun: result.evidence.dryRun});
  } catch (error) {
    log({event: 'refused', ok: false, reason: error instanceof Refusal ? error.code : 'preflight.error'});
    process.exitCode = 1;
  }
}
