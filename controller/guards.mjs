// Step 3 guards: run immediately before any private release code. They re-check the
// dispatch, confirm the evidence file and artifact tree are exactly what preflight wrote,
// confirm credential separation, the checked-out commit and the pinned policy modules.
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {Refusal, checkArtifact, checkDispatch, checkRun, sha256, treeDigest} from './evidence.mjs';
import {checkPins} from './pins.mjs';

const need = (ok, code) => { if (!ok) throw new Refusal(code); };
export async function promoteGuards({env, sourceDir, pins, gitHead = defaultHead}) {
  const input = checkDispatch(env);
  // Credential separation, enforced by the process and not only by the workflow.
  need(!env.SOURCE_READ_TOKEN && !env.GH_TOKEN, 'token.source_present');
  if (input.dryRun) need(!env.CLOUDFLARE_API_TOKEN && !env.STAGING_WORKER_SECRETS_JSON && !env.OPS_HEALTH_TOKEN, 'dryrun.credentials');
  else need(env.RELEASE_DEPLOYMENTS_ENABLED === 'true' && !!env.CLOUDFLARE_API_TOKEN && !!env.GITHUB_TOKEN, 'deploy.authorization');
  need(/^[a-f0-9]{64}$/.test(env.EVIDENCE_SHA256 || '') && /^[a-f0-9]{64}$/.test(env.CANDIDATE_TREE_SHA256 || '') && !!env.EVIDENCE_DIR, 'evidence.pointer');
  let text;
  try { text = await readFile(path.join(env.EVIDENCE_DIR, 'evidence.json'), 'utf8'); } catch { throw new Refusal('evidence.missing'); }
  need(sha256(text) === env.EVIDENCE_SHA256, 'evidence.tampered');
  const evidence = JSON.parse(text);
  need(evidence.version === 1 && evidence.source === input.source && evidence.runId === input.runId && evidence.phase === input.phase
    && evidence.dryRun === input.dryRun && evidence.artifactSha256 === input.artifactSha256, 'evidence.mismatch');
  // Re-run the pure checks on the recorded snapshots.
  checkRun(evidence.run, input);
  checkArtifact({artifacts: [evidence.artifact]}, input);
  need(await treeDigest(path.join(env.EVIDENCE_DIR, 'candidate')) === env.CANDIDATE_TREE_SHA256, 'candidate.tampered');
  need(gitHead(sourceDir) === input.source, 'source.head');
  await checkPins(sourceDir, pins);
  return {...input, evidence};
}
function defaultHead(dir) {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {encoding: 'utf8'});
  return result.status === 0 ? result.stdout.trim() : '';
}
