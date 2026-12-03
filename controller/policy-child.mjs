// Runs INSIDE the sandbox (unprivileged user, no network, empty environment, output discarded).
// It first proves it is isolated, then runs the source's own policy chain on the records in its
// input file and writes a small result file. Nothing is printed. The chain is the same as the
// source repository's scripts/promote-release.mjs, minus the steps that need a credential or the network.
import {access, mkdir, readFile, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {SANDBOX_UID} from './sandbox.mjs';
import {publicReason} from './log.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');
class Stop extends Error { constructor(code) { super(code); this.code = code; } }
const need = (ok, code) => { if (!ok) throw new Stop(code); };

async function networkReachable() {
  try { await fetch('https://api.github.com/', {signal: AbortSignal.timeout(4000)}); return true; } catch { return false; }
}
// `probe` and `uid` are injectable so tests can exercise the refusal paths.
export async function runChild({inputFile, resultFile, sourceDir = process.cwd(), probe = networkReachable, uid = process.getuid?.()}) {
  const write = result => writeFile(resultFile, JSON.stringify(result));
  try {
    need(uid === SANDBOX_UID, 'sandbox.uid');
    need(!(await probe()), 'sandbox.network');
    need(!process.env.GITHUB_TOKEN && !process.env.CLOUDFLARE_API_TOKEN && !process.env.ACTIONS_RUNTIME_TOKEN && !process.env.GITHUB_ENV, 'sandbox.environment');
    const input = JSON.parse(await readFile(inputFile, 'utf8'));
    for (const dir of [sourceDir, input.root, input.scratch]) await access(dir, constants.R_OK | constants.X_OK).catch(() => { throw new Stop('sandbox.unreadable'); });
    const result = await policyChain(input, sourceDir);
    await write({ok: true, ...result});
    return 0;
  } catch (error) {
    await write({ok: false, reason: error instanceof Stop ? error.code : publicReason(error)}).catch(() => {});
    return 1;
  }
}

async function policyChain(input, sourceDir) {
  const {source, phase, dryRun, root, scratch, run: candidateRun, environment, branchPolicies, ref, actor, triggeringActor, records} = input;
  const load = name => import(pathToFileURL(path.join(sourceDir, name)).href);
  const [{verifyArtifact}, {infrastructureConfig}, {validateReleaseEnvironments}, {releasePolicy}, {releaseSmokePlan}, {releaseAccountPolicy, pilotReleasePhase}, {INITIAL_STAGING_PHASES, validateInitialFinancialReview}] = await Promise.all([
    'scripts/release-artifact.mjs', 'scripts/infrastructure-config.mjs', 'lib/release-config.mjs', 'lib/release-policy.mjs', 'lib/release-smoke.mjs',
    'lib/first-deployment-pilot.mjs', 'lib/initial-staging.mjs'].map(load));
  const target = 'staging', manifest = await verifyArtifact(root, source);
  const inputs = JSON.parse(records.topologies || '{}'), configs = {};
  for (const name of ['local', 'staging', 'production']) configs[name] = await infrastructureConfig(inputs[name], {initialPhase: name === target && INITIAL_STAGING_PHASES.includes(phase) ? phase : undefined});
  for (const name of ['staging', 'production']) for (const flag of ['scheduledBackups', 'retentionEnabled', 'privacyRetentionEnabled', 'subscriptionReminders', 'requireOffsite', 'maintenance']) need(typeof inputs[name][flag] === 'boolean', 'release.flags');
  validateReleaseEnvironments(configs);
  const pilotPolicy = JSON.parse(await readFile(path.join(sourceDir, 'config/infrastructure/first-deployment-pilot.policy.json'), 'utf8'));
  const accountPolicy = releaseAccountPolicy({target, inputs, configs, policy: pilotPolicy, inventory: JSON.parse(records.inventory || 'null')});
  need(accountPolicy.pilot, 'pilot.required');
  const commits = validateInitialFinancialReview(JSON.parse(records.financial || 'null'), {source, target});
  for (const commit of commits) need(spawnSync('git', ['merge-base', '--is-ancestor', commit, source], {cwd: sourceDir, stdio: 'ignore'}).status === 0, 'financial.ancestry');
  const config = configs[target];
  need(!/^0+$/.test(config.account_id) && !config.d1_databases.some(d => /^00000000-/.test(d.database_id)), 'infra.placeholder');
  const manifestHash = sha256(await readFile(path.join(root, 'manifest.json'))), topologyHash = sha256(JSON.stringify(inputs)), catalogHash = sha256(await readFile(path.join(root, 'config/migrations.json')));
  const migration = JSON.parse(records.migration || '{}');
  let stagingException;
  if (records.exception) { try { stagingException = JSON.parse(records.exception); } catch { throw new Stop('exception.json'); } }
  releasePolicy({stagingException, branchPolicies: stagingException ? branchPolicies : undefined, actor, triggeringActor, target, source, manifest, candidateRun, repository: 'hamdysaleh00/Tap4Service', environment, ref, staging: undefined,
    manifestHash, topologyHash, migration, catalogHash, masterId: config.d1_databases.find(d => d.binding === 'MASTER_DB').database_id, deployment: config.vars.TAP4SERVICE_DEPLOYMENT});
  // A dry run has no real health credential; a placeholder is used only inside these pure checks.
  const policyEnv = {PILOT_PHASE: phase, OPS_HEALTH_TOKEN: dryRun ? 'dry-run-placeholder-not-a-credential-000000' : records.opsHealthToken, SMOKE_FIXTURES_JSON: records.smokeFixtures};
  const releasePhase = pilotReleasePhase(target, accountPolicy, config, policyEnv, migration);
  const fixtures = releasePhase === 'acceptance' && !dryRun ? releaseSmokePlan(target, config, policyEnv) : [];
  config.main = path.join(root, 'dist/server/index.js'); config.assets.directory = path.join(root, 'dist/client'); config.vars.TAP4SERVICE_RELEASE_SHA = source;
  await mkdir(scratch, {recursive: true});
  await writeFile(path.join(scratch, 'wrangler.local.jsonc'), JSON.stringify(config, null, 2));
  if (fixtures.length) await writeFile(path.join(scratch, 'fixtures.json'), JSON.stringify(fixtures));
  return {releasePhase, manifestHash, topologyHash, pilot: true, hasFixtures: fixtures.length > 0};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [inputFile, resultFile] = process.argv.slice(2);
  process.exitCode = await runChild({inputFile, resultFile});
}
