// Step 3 of a promotion, run from the checked-out source directory. Staging only.
// All source code that evaluates the release records or compiles the release runs in the SANDBOX
// (see sandbox.mjs): unprivileged user, no network, empty environment, discarded output. This process
// is controller code only. It guards, fetches the protected-environment facts, runs the sandbox, and
// validates what comes back. Only a real deployment ever holds a Cloudflare credential, and only the
// final `wrangler deploy` (outside the sandbox) receives it. The policy chain is the source's own,
// unchanged and pinned; see policy-child.mjs.
import {readFile, rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {CONTROLLER_REPO, ENVIRONMENT} from './policy.mjs';
import {Refusal, treeDigest} from './evidence.mjs';
import {assertFrozen, freezeFinalConfig, validateRenderedConfig, wranglerCommand} from './config-guard.mjs';
import {promoteGuards} from './guards.mjs';
import {log, publicReason, wranglerSummary} from './log.mjs';
import {runPolicyInSandbox} from './run-policy.mjs';
import {runSandboxed} from './sandbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env, sourceDir = process.cwd(), target = ENVIRONMENT;
const need = (ok, code) => { if (!ok) throw new Refusal(code); };
const scratch = path.join(process.env.RUNNER_TEMP || sourceDir, 'controller-sandbox');
const finalDir = path.join(process.env.RUNNER_TEMP || sourceDir, 'controller-final'); // written and read only by this process; never by the sandbox

async function main() {
  const pins = JSON.parse(await readFile(path.join(here, 'pins.json'), 'utf8'));
  const {source, phase, dryRun, evidence} = await promoteGuards({env, sourceDir, pins});
  const root = path.join(env.EVIDENCE_DIR, 'candidate');
  // Protected-environment facts come from this repository, using its own short-lived token.
  async function controllerApi(endpoint) {
    const response = await fetch('https://api.github.com/repos/' + CONTROLLER_REPO + '/' + endpoint, {headers: {Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json'}, signal: AbortSignal.timeout(10000)});
    need(response.ok, 'controller.api');
    return response.json();
  }
  const environment = await controllerApi('environments/' + target);
  const branchPolicies = env.STAGING_SINGLE_MAINTAINER_EXCEPTION_JSON ? (await controllerApi('environments/staging/deployment-branch-policies?per_page=100')).branch_policies : undefined;
  const input = {
    source, phase, dryRun, root, run: evidence.run, environment, branchPolicies, ref: env.GITHUB_REF, actor: env.GITHUB_ACTOR, triggeringActor: env.GITHUB_TRIGGERING_ACTOR,
    records: {topologies: env.RELEASE_TOPOLOGIES_JSON, inventory: env.FIRST_DEPLOYMENT_INVENTORY_JSON, financial: env.FINANCIAL_RELEASE_REVIEW_JSON, migration: env.MIGRATION_REVIEW_JSON,
      exception: env.STAGING_SINGLE_MAINTAINER_EXCEPTION_JSON, opsHealthToken: dryRun ? undefined : env.OPS_HEALTH_TOKEN, smokeFixtures: dryRun ? undefined : env.SMOKE_FIXTURES_JSON},
  };
  const result = await runPolicyInSandbox({input, scratch, sourceDir, evidenceDir: env.EVIDENCE_DIR});
  log({event: 'guards-passed', ok: true, sha: source, phase: result.releasePhase, dryRun});
  // The sandbox produced a configuration; this process now decides whether it may be used. It is validated against the pinned pilot policy and
  // the separately generated account inventory (four exact staging hosts, exact resources, per-phase bindings and migrations), then FROZEN:
  // the validated object is written to a new read-only file in a directory only this process controls, and Wrangler is given that file only.
  let config;
  try { config = JSON.parse(await readFile(path.join(scratch, 'wrangler.local.jsonc'), 'utf8')); } catch { throw new Refusal('config.unreadable'); }
  let inventory;
  try { inventory = JSON.parse(env.FIRST_DEPLOYMENT_INVENTORY_JSON || 'null'); } catch { throw new Refusal('config.inventory'); }
  const policy = JSON.parse(await readFile(path.join(sourceDir, 'config/infrastructure/first-deployment-pilot.policy.json'), 'utf8')); // pinned file
  validateRenderedConfig(config, {policy, phase: result.releasePhase, root, source, inventory});
  const frozen = await freezeFinalConfig({config, dir: finalDir});
  log({event: 'config-validated', ok: true, sha: source, phase: result.releasePhase});
  const candidateDir = path.join(env.EVIDENCE_DIR, 'candidate');
  // Immediately before use: the configuration file and the verified artifact must be exactly what was validated.
  const unchanged = async () => { await assertFrozen(frozen); need(await treeDigest(candidateDir) === env.CANDIDATE_TREE_SHA256, 'candidate.changed'); };
  const wrangler = path.join(sourceDir, 'node_modules/wrangler/bin/wrangler.js');

  if (dryRun) {
    // Compile and check inside the same sandbox: no credential, no network, discarded output.
    await unchanged();
    const command = wranglerCommand({wrangler, frozen, dryRunOutDir: path.join(scratch, 'out')});
    const status = runSandboxed({script: command.args[0], args: command.args.slice(1), scratch, cwd: command.cwd});
    need(status === 0, 'dryrun.failed');
    log({event: 'dry-run-complete', ok: true, sha: source, phase: result.releasePhase, dryRun: true});
    return;
  }

  // Real deployment. Pinned secret-file plumbing runs here, after every guard passed.
  const load = name => import(pathToFileURL(path.join(sourceDir, name)).href);
  const {stageWorkerSecretFile, secretUploadRequired, secretUploadAllowed} = await load('scripts/worker-secret-delivery.mjs');
  const releasePhase = result.releasePhase;
  need(!secretUploadRequired(releasePhase) || !!env.STAGING_WORKER_SECRETS_JSON, 'secrets.required');
  let staged;
  try {
    if (secretUploadAllowed(releasePhase) && env.STAGING_WORKER_SECRETS_JSON) staged = await stageWorkerSecretFile(env.STAGING_WORKER_SECRETS_JSON, {target, pilot: true, phase: releasePhase, keyId: config.vars.BACKUP_ACTIVE_KEY_ID});
    await unchanged();
    const command = wranglerCommand({wrangler, frozen, secretsFile: staged?.file});
    const run = spawnSync(process.execPath, command.args, {cwd: command.cwd, env: {PATH: env.PATH, HOME: command.home, CI: '1', WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: config.account_id}, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024});
    for (const line of wranglerSummary(run.stdout + '\n' + run.stderr)) log({event: 'wrangler', reason: line});
    need(run.status === 0, 'deploy.failed');
  } finally {
    // Once `wrangler deploy` has returned, this process needs neither the Cloudflare token nor the secret bundle again.
    if (staged) await staged.cleanup();
    delete env.STAGING_WORKER_SECRETS_JSON; delete env.CLOUDFLARE_API_TOKEN;
  }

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
    log({event: 'phase-verified', ok: true, sha: source, phase: releasePhase, reason: 'hosted acceptance NOT RUN; not production eligible'});
    return;
  }
  await probe(origin + '/readyz');
  need(await heartbeat(24), 'probe.heartbeat');
  const fixtures = result.hasFixtures ? JSON.parse(await readFile(path.join(scratch, 'fixtures.json'), 'utf8')) : [];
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
  log({event: 'refused', ok: false, reason: error instanceof Refusal ? error.code : publicReason(error)});
  process.exitCode = 1;
} finally {
  await rm(scratch, {recursive: true, force: true}).catch(() => {});
  await rm(finalDir, {recursive: true, force: true}).catch(() => {});
}
