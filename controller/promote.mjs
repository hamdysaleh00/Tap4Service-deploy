// Step 3 of a promotion, run from the checked-out source directory. Staging only.
// It applies the guards, then the SAME policy chain as the source repository's
// scripts/promote-release.mjs, using the source's own modules (pinned, unchanged), with
// three deliberate differences:
//   1. the CI run and artifact come from verified preflight evidence in the source repository,
//      while the protected-environment data comes from THIS repository's staging environment;
//   2. there is no production target, and only the first-pilot account policy is accepted;
//   3. dry-run mode never receives or uses Cloudflare credentials, and output is allowlisted.
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {CONTROLLER_REPO, ENVIRONMENT, SOURCE_REPO} from './policy.mjs';
import {Refusal, sha256} from './evidence.mjs';
import {promoteGuards} from './guards.mjs';
import {log, wranglerSummary} from './log.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env, sourceDir = process.cwd(), target = ENVIRONMENT;
const need = (ok, code) => { if (!ok) throw new Refusal(code); };
const bare = path.join(process.env.RUNNER_TEMP || sourceDir, 'controller-run');

async function main() {
  const pins = JSON.parse(await readFile(path.join(here, 'pins.json'), 'utf8'));
  const {source, phase, dryRun} = await promoteGuards({env, sourceDir, pins});
  const load = name => import(pathToFileURL(path.join(sourceDir, name)).href);
  const [{verifyArtifact}, {infrastructureConfig}, {validateReleaseEnvironments}, {releasePolicy}, {releaseSmokePlan}, {releaseAccountPolicy, pilotReleasePhase, initialPilotEvidence}, {stageWorkerSecretFile, secretUploadRequired, secretUploadAllowed}, {INITIAL_STAGING_PHASES, validateInitialFinancialReview}] = await Promise.all([
    'scripts/release-artifact.mjs', 'scripts/infrastructure-config.mjs', 'lib/release-config.mjs', 'lib/release-policy.mjs', 'lib/release-smoke.mjs',
    'lib/first-deployment-pilot.mjs', 'scripts/worker-secret-delivery.mjs', 'lib/initial-staging.mjs'].map(load));
  const root = path.join(env.EVIDENCE_DIR, 'candidate'), evidence = JSON.parse(await readFile(path.join(env.EVIDENCE_DIR, 'evidence.json'), 'utf8'));
  const manifest = await verifyArtifact(root, source);
  // Protected-environment facts come from this repository, using its own short-lived token.
  async function controllerApi(endpoint) {
    const response = await fetch('https://api.github.com/repos/' + CONTROLLER_REPO + '/' + endpoint, {headers: {Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json'}, signal: AbortSignal.timeout(10000)});
    need(response.ok, 'controller.api');
    return response.json();
  }
  const environment = await controllerApi('environments/' + target);
  const inputs = JSON.parse(env.RELEASE_TOPOLOGIES_JSON || '{}'), configs = {};
  for (const name of ['local', 'staging', 'production']) configs[name] = await infrastructureConfig(inputs[name], {initialPhase: name === target && INITIAL_STAGING_PHASES.includes(phase) ? phase : undefined});
  for (const name of ['staging', 'production']) for (const flag of ['scheduledBackups', 'retentionEnabled', 'privacyRetentionEnabled', 'subscriptionReminders', 'requireOffsite', 'maintenance']) need(typeof inputs[name][flag] === 'boolean', 'release.flags');
  validateReleaseEnvironments(configs);
  const pilotPolicy = JSON.parse(await readFile('config/infrastructure/first-deployment-pilot.policy.json', 'utf8'));
  const accountPolicy = releaseAccountPolicy({target, inputs, configs, policy: pilotPolicy, inventory: JSON.parse(env.FIRST_DEPLOYMENT_INVENTORY_JSON || 'null')});
  need(accountPolicy.pilot, 'pilot.required'); // this controller serves only the approved first-staging pilot
  const commits = validateInitialFinancialReview(JSON.parse(env.FINANCIAL_RELEASE_REVIEW_JSON || 'null'), {source, target});
  for (const commit of commits) need(spawnSync('git', ['merge-base', '--is-ancestor', commit, source], {stdio: 'ignore'}).status === 0, 'financial.ancestry');
  const config = configs[target];
  need(!/^0+$/.test(config.account_id) && !config.d1_databases.some(d => /^00000000-/.test(d.database_id)), 'infra.placeholder');
  const manifestHash = sha256(await readFile(path.join(root, 'manifest.json'))), topologyHash = sha256(JSON.stringify(inputs)), catalogHash = sha256(await readFile(path.join(root, 'config/migrations.json')));
  const migration = JSON.parse(env.MIGRATION_REVIEW_JSON || '{}');
  let stagingException;
  if (env.STAGING_SINGLE_MAINTAINER_EXCEPTION_JSON) { try { stagingException = JSON.parse(env.STAGING_SINGLE_MAINTAINER_EXCEPTION_JSON); } catch { throw new Refusal('exception.json'); } }
  const branchPolicies = stagingException ? (await controllerApi('environments/staging/deployment-branch-policies?per_page=100')).branch_policies : undefined;
  releasePolicy({stagingException, branchPolicies, actor: env.GITHUB_ACTOR, triggeringActor: env.GITHUB_TRIGGERING_ACTOR, target, source, manifest, candidateRun: evidence.run, repository: SOURCE_REPO, environment, ref: env.GITHUB_REF, staging: undefined, manifestHash, topologyHash, migration, catalogHash, masterId: config.d1_databases.find(d => d.binding === 'MASTER_DB').database_id, deployment: config.vars.TAP4SERVICE_DEPLOYMENT});
  // The release policy reads PILOT_PHASE and the health credential from this object. A dry run has no real
  // credential, so it gets a placeholder that is used only inside these pure checks.
  const policyEnv = {...env, PILOT_PHASE: phase, ...(dryRun ? {OPS_HEALTH_TOKEN: 'dry-run-placeholder-not-a-credential-000000'} : {})};
  const releasePhase = pilotReleasePhase(target, accountPolicy, config, policyEnv, migration);
  const fixtures = releasePhase === 'acceptance' && !dryRun ? releaseSmokePlan(target, config, env) : [];
  log({event: 'guards-passed', ok: true, sha: source, phase: releasePhase, dryRun});

  // Render only after every guard passed; deploy the previously verified bytes.
  config.main = path.join(root, 'dist/server/index.js'); config.assets.directory = path.join(root, 'dist/client'); config.vars.TAP4SERVICE_RELEASE_SHA = source;
  await rm(bare, {recursive: true, force: true}); await mkdir(bare, {recursive: true});
  const file = path.join(bare, 'wrangler.local.jsonc');
  await writeFile(file, JSON.stringify(config, null, 2));
  const wrangler = path.join(sourceDir, 'node_modules/wrangler/bin/wrangler.js');
  const baseEnv = {PATH: env.PATH, HOME: bare, CI: '1', WRANGLER_SEND_METRICS: 'false'};
  const run = (args, extraEnv) => { const r = spawnSync(process.execPath, [wrangler, ...args], {env: {...baseEnv, ...extraEnv}, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024}); for (const line of wranglerSummary(r.stdout + '\n' + r.stderr)) log({event: 'wrangler', reason: line}); return r.status; };
  if (dryRun) {
    // No Cloudflare token, no secret bundle, no network by design: compile and check only.
    need(run(['deploy', '--dry-run', '--outdir', path.join(bare, 'out'), '--config', file], {}) === 0, 'dryrun.failed');
    log({event: 'dry-run-complete', ok: true, sha: source, phase: releasePhase, dryRun: true});
    return;
  }
  need(!(accountPolicy.pilot && secretUploadRequired(releasePhase)) || !!env.STAGING_WORKER_SECRETS_JSON, 'secrets.required');
  let stagedSecrets;
  try {
    if (secretUploadAllowed(releasePhase) && env.STAGING_WORKER_SECRETS_JSON) stagedSecrets = await stageWorkerSecretFile(env.STAGING_WORKER_SECRETS_JSON, {target, pilot: accountPolicy.pilot, phase: releasePhase, keyId: config.vars.BACKUP_ACTIVE_KEY_ID});
    need(run(['deploy', '--config', file, ...(stagedSecrets ? ['--secrets-file', stagedSecrets.file] : [])], {CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: config.account_id}) === 0, 'deploy.failed');
  } finally { if (stagedSecrets) await stagedSecrets.cleanup(); delete env.STAGING_WORKER_SECRETS_JSON; }
  const origin = 'https://' + config.vars.TAP4SERVICE_ADMIN_HOST;
  const probe = async (url, options = {}, expectedStatus = 200) => {
    const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(15000), ...options});
    need(response.status === expectedStatus && response.headers.get('X-Release-Commit') === source && response.headers.get('X-Release-Environment') === target, 'probe.mismatch');
    return response;
  };
  const heartbeat = async attempts => { for (let attempt = 0; attempt < attempts; attempt++) { try { await probe(origin + '/opsz', {headers: {Authorization: 'Bearer ' + env.OPS_HEALTH_TOKEN}}); return true; } catch { if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 30000)); } } return false; };
  if (releasePhase !== 'acceptance') {
    await probe(origin + '/healthz'); await probe('https://' + config.vars.TAP4SERVICE_PRIMARY_DOMAIN + '/healthz');
    await probe(origin + '/readyz', {}, ['enrollment', 'operations'].includes(releasePhase) ? 200 : 503);
    if (['transport', 'bootstrap'].includes(releasePhase)) await probe(origin + '/api/auth/login', {method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'}, body: '{}'}, 503);
    if (releasePhase === 'operations') need(await heartbeat(44), 'probe.heartbeat');
    initialPilotEvidence({phase: releasePhase, source, manifestHash, topologyHash});
    log({event: 'phase-verified', ok: true, sha: source, phase: releasePhase, reason: 'hosted acceptance NOT RUN; not production eligible'});
    return;
  }
  await probe(origin + '/readyz');
  need(await heartbeat(24), 'probe.heartbeat');
  for (const fixture of fixtures) {
    const login = await probe(fixture.origin + '/api/auth/login', {method: 'POST', headers: {Origin: fixture.origin, 'Content-Type': 'application/json'}, body: JSON.stringify({email: fixture.email, password: fixture.password})});
    const cookie = login.headers.get('set-cookie')?.split(';')[0]; need(!!cookie, 'acceptance.login');
    const state = await (await probe(fixture.origin + '/api/state', {headers: {cookie}})).json(); need(state.restaurant?.id === fixture.restaurantId, 'acceptance.identity');
    const foreign = fixtures.find(f => f !== fixture), denied = await fetch(fixture.origin + '/api/state?restaurant=' + encodeURIComponent(foreign.restaurantId), {headers: {cookie}, redirect: 'error', signal: AbortSignal.timeout(15000)});
    need(denied.status === 403, 'acceptance.isolation');
  }
  log({event: 'acceptance-verified', ok: true, sha: source, phase: releasePhase});
}

try { await main(); }
catch (error) {
  const reason = error instanceof Refusal ? error.code : error instanceof SyntaxError ? 'input.invalid_json' : error?.message;
  log({event: 'refused', ok: false, reason});
  process.exitCode = 1;
} finally {
  await rm(bare, {recursive: true, force: true}).catch(() => {});
}
