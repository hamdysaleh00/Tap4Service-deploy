// The rendered Wrangler configuration is produced by private code. These tests pin what the controller will let Wrangler consume:
// four exact staging hosts (never the apex or another route), exact resources cross-checked against the separate inventory, exact
// per-phase Durable Objects, migrations, Cron and Queue consumer, and the guarantee that the validated file is the one that is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {assertFrozen, freezeFinalConfig, validateRenderedConfig, wranglerCommand} from '../controller/config-guard.mjs';
import {refuses} from './helpers.mjs';

const ROOT = path.join(os.tmpdir(), 'evidence-fixture', 'candidate'), SOURCE = 'a'.repeat(40);
const policy = {accountId: '0123456789abcdef0123456789abcdef', zone: 'example.test', worker: 'staging-worker', deployment: 'staging-v1', primaryDomain: 'staging.example.test', adminHost: 'admin.staging.example.test',
  customDomains: ['staging.example.test', 'admin.staging.example.test', 'pilot-a.staging.example.test', 'pilot-b.staging.example.test'], masterName: 'm-db',
  slots: {TENANT_PILOT_A: 'a-db', TENANT_PILOT_B: 'b-db', TENANT_RECOVERY: 'r-db'}, backupBucket: 'private-bucket', queue: 'recovery-q', deadLetterQueue: 'recovery-dlq'};
const ids = {MASTER_DB: '11111111-1111-4111-8111-111111111111', TENANT_PILOT_A: '22222222-2222-4222-8222-222222222222', TENANT_PILOT_B: '33333333-3333-4333-8333-333333333333', TENANT_RECOVERY: '44444444-4444-4444-8444-444444444444'};
const names = {MASTER_DB: policy.masterName, ...policy.slots};
const inventory = () => ({pilotResources: {databases: Object.entries(ids).map(([b, id]) => ({id, name: names[b]})), buckets: [{name: policy.backupBucket}], queues: [{name: policy.queue}, {name: policy.deadLetterQueue}], workers: [], pages: [], routes: [], customDomains: []}});
const KDF = {name: 'AUTH_KDF', class_name: 'AuthKdf'}, HUB = {name: 'REALTIME_HUB', class_name: 'RealtimeHub'};
function makeConfig(phase) {
  const background = ['operations', 'acceptance'].includes(phase);
  const config = {
    name: policy.worker, main: path.join(ROOT, 'dist/server/index.js'), no_bundle: true, find_additional_modules: true, rules: [{type: 'ESModule', globs: ['**/*.js', '**/*.mjs']}],
    compatibility_date: '2026-05-15', compatibility_flags: ['nodejs_compat'], workers_dev: false, preview_urls: false,
    assets: {directory: path.join(ROOT, 'dist/client'), binding: 'ASSETS', run_worker_first: true},
    vars: {TAP4SERVICE_ENVIRONMENT: 'staging', TAP4SERVICE_DEPLOYMENT: policy.deployment, TAP4SERVICE_RELEASE_SHA: SOURCE, TAP4SERVICE_ADMIN_HOST: policy.adminHost, TAP4SERVICE_PRIMARY_DOMAIN: policy.primaryDomain, TAP2SERVE_PRODUCTION: 'true', BACKUP_ACTIVE_KEY_ID: 'staging-v1'},
    d1_databases: Object.entries(ids).map(([binding, database_id]) => ({binding, database_name: names[binding], database_id})),
    r2_buckets: [{binding: 'TENANT_BACKUPS', bucket_name: policy.backupBucket}],
    queues: {producers: [{binding: 'RECOVERY_QUEUE', queue: policy.queue}], consumers: background ? [{queue: policy.queue, max_batch_size: 1, max_concurrency: 1, max_retries: 5, dead_letter_queue: policy.deadLetterQueue}] : []},
    ratelimits: [{name: 'POLL_IP_LIMITER', namespace_id: '6200', simple: {limit: 12000, period: 60}}],
    triggers: {crons: background ? ['*/5 * * * *'] : []}, observability: {enabled: true},
    routes: policy.customDomains.map(pattern => ({pattern, custom_domain: true, zone_name: policy.zone})), account_id: policy.accountId,
  };
  if (phase === 'enrollment') { config.durable_objects = {bindings: [KDF]}; config.migrations = [{tag: 'auth-kdf-v1', new_sqlite_classes: ['AuthKdf']}]; }
  if (background) { config.durable_objects = {bindings: [KDF, HUB]}; config.migrations = [{tag: 'auth-kdf-v1', new_sqlite_classes: ['AuthKdf']}, {tag: 'realtime-v1', new_sqlite_classes: ['RealtimeHub']}]; }
  return config;
}
const check = (config, phase, inv = inventory(), over = {}) => validateRenderedConfig(config, {policy, phase, root: ROOT, source: SOURCE, inventory: inv, ...over});
const PHASES = ['transport', 'bootstrap', 'enrollment', 'operations', 'acceptance'];

test('positive: the intended configuration of every phase is accepted', () => { for (const phase of PHASES) check(makeConfig(phase), phase); });

const mutations = [
  // routes: only the four approved hosts, as custom domains, in the approved zone
  ['production apex route', 'config.routes', c => { c.routes[0].pattern = 'example.test'; }],
  ['apex added as a fifth route', 'config.routes', c => { c.routes.push({pattern: 'example.test', custom_domain: true, zone_name: 'example.test'}); }],
  ['wildcard pattern', 'config.routes', c => { c.routes[1].pattern = '*.staging.example.test/*'; }],
  ['wildcard host', 'config.routes', c => { c.routes[1].pattern = '*.example.test'; }],
  ['unauthorized extra host', 'config.routes', c => { c.routes.push({pattern: 'www.example.test', custom_domain: true, zone_name: 'example.test'}); }],
  ['a host missing', 'config.routes', c => { c.routes.pop(); }],
  ['a duplicate host replaces another', 'config.routes', c => { c.routes[3] = {...c.routes[0]}; }],
  ['path-style route instead of a custom domain', 'config.routes', c => { c.routes[0] = {pattern: 'staging.example.test/*', zone_name: 'example.test'}; }],
  ['custom_domain false', 'config.routes', c => { c.routes[2].custom_domain = false; }],
  ['another zone', 'config.routes', c => { c.routes[0].zone_name = 'other.test'; }],
  ['extra key on a route', 'config.routes', c => { c.routes[0].script = 'other'; }],
  ['routes removed', 'config.routes', c => { delete c.routes; }],
  ['workers.dev enabled', 'config.public_urls', c => { c.workers_dev = true; }],
  ['preview URLs enabled', 'config.public_urls', c => { c.preview_urls = true; }],
  // identity and runtime
  ['another account', 'config.identity', c => { c.account_id = 'f'.repeat(32); }],
  ['another Worker name', 'config.identity', c => { c.name = 'landing'; }],
  ['extra compatibility flag', 'config.runtime', c => { c.compatibility_flags.push('experimental'); }],
  ['bad compatibility date', 'config.runtime', c => { c.compatibility_date = 'latest'; }],
  // products that must not appear
  ...['services', 'kv_namespaces', 'send_email', 'tail_consumers', 'unsafe', 'vectorize', 'ai', 'browser', 'env', 'dev', 'limits', 'hyperdrive', 'analytics_engine_datasets', 'mtls_certificates', 'workflows', 'pipelines', 'containers', 'secrets_store_secrets']
    .map(key => ['unexpected top-level key ' + key, 'config.keys', c => { c[key] = key === 'limits' ? {cpu_ms: 1000} : [{binding: 'X'}]; }]),
  // D1, R2, Queues
  ['wrong D1 binding name', 'config.d1', c => { c.d1_databases[1].binding = 'OTHER'; }],
  ['extra D1 database', 'config.d1', c => { c.d1_databases.push({binding: 'EXTRA', database_name: 'x', database_id: '55555555-5555-4555-8555-555555555555'}); }],
  ['D1 name not approved', 'config.d1', c => { c.d1_databases[0].database_name = 'prod-db'; }],
  ['D1 id not a UUID', 'config.d1', c => { c.d1_databases[0].database_id = 'not-a-uuid'; }],
  ['D1 id differs from the inventory', 'config.d1_inventory', c => { c.d1_databases[2].database_id = '66666666-6666-4666-8666-666666666666'; }],
  ['wrong R2 bucket', 'config.r2', c => { c.r2_buckets[0].bucket_name = 'landing-assets'; }],
  ['extra R2 bucket', 'config.r2', c => { c.r2_buckets.push({binding: 'MEDIA', bucket_name: 'other'}); }],
  ['R2 bucket jurisdiction added', 'config.r2', c => { c.r2_buckets[0].jurisdiction = 'eu'; }],
  ['wrong producer queue', 'config.queues', c => { c.queues.producers[0].queue = 'other-q'; }],
  ['second producer', 'config.queues', c => { c.queues.producers.push({binding: 'X', queue: 'x'}); }],
  ['extra queues key', 'config.queues', c => { c.queues.extra = []; }],
];
test('negative: every unauthorized configuration is refused with its fixed code (all phases)', async () => {
  for (const phase of PHASES) for (const [label, code, mutate] of mutations) {
    const config = makeConfig(phase); mutate(config);
    await refuses(() => check(config, phase), code).catch(error => { error.message = label + ' (' + phase + '): ' + error.message; throw error; });
  }
});

test('negative: phase-specific rules for background work, Durable Objects and migrations', async () => {
  const cases = [
    ['transport', 'config.background', c => { c.triggers.crons = ['*/5 * * * *']; }], ['bootstrap', 'config.background', c => { c.queues.consumers = [{queue: policy.queue, dead_letter_queue: policy.deadLetterQueue}]; }],
    ['enrollment', 'config.background', c => { c.triggers.crons = ['* * * * *']; }],
    ['operations', 'config.cron', c => { c.triggers.crons = ['* * * * *']; }], ['operations', 'config.cron', c => { c.triggers.crons = []; }],
    ['operations', 'config.consumer', c => { c.queues.consumers = []; }], ['operations', 'config.consumer', c => { c.queues.consumers[0].dead_letter_queue = 'other-dlq'; }],
    ['operations', 'config.consumer', c => { c.queues.consumers[0].queue = 'other-q'; }], ['operations', 'config.consumer', c => { c.queues.consumers[0].script = 'x'; }],
    ['transport', 'config.durable_objects', c => { c.durable_objects = {bindings: [KDF]}; }], ['bootstrap', 'config.durable_objects', c => { c.migrations = [{tag: 'auth-kdf-v1', new_sqlite_classes: ['AuthKdf']}]; }],
    ['enrollment', 'config.durable_objects', c => { delete c.durable_objects; }], ['enrollment', 'config.durable_objects', c => { c.durable_objects = {bindings: [KDF, HUB]}; }],
    ['enrollment', 'config.durable_objects', c => { c.migrations = []; }],
    ['operations', 'config.durable_objects', c => { c.durable_objects = {bindings: [KDF]}; }], ['operations', 'config.durable_objects', c => { c.durable_objects = {bindings: [HUB, KDF]}; }],
    ['operations', 'config.durable_objects', c => { c.durable_objects.bindings[0] = {...KDF, script_name: 'other'}; }], ['operations', 'config.durable_objects', c => { c.migrations.reverse(); }],
    ['operations', 'config.durable_objects', c => { c.migrations[0] = {tag: 'auth-kdf-v1', new_classes: ['AuthKdf']}; }], ['operations', 'config.durable_objects', c => { c.migrations.push({tag: 'x', deleted_classes: ['AuthKdf']}); }],
    ['acceptance', 'config.durable_objects', c => { c.durable_objects.bindings.push({name: 'EXTRA', class_name: 'Other'}); }],
  ];
  for (const [phase, code, mutate] of cases) { const config = makeConfig(phase); mutate(config); await refuses(() => check(config, phase), code); }
});

test('negative: artifact paths, variables, local flags and missing inputs', async () => {
  const cases = [
    ['config.artifact', c => { c.main = '/somewhere/else/index.js'; }], ['config.artifact', c => { c.assets.directory = '/tmp/assets'; }], ['config.artifact', c => { c.assets.binding = 'OTHER'; }],
    ['config.artifact', c => { c.assets.run_worker_first = false; }], ['config.artifact', c => { c.assets.extra = true; }],
    ['config.vars', c => { c.vars.CLOUDFLARE_API_TOKEN = 'x'; }], ['config.vars', c => { c.vars.AUTH_MFA_KEY = 'x'; }], ['config.vars', c => { c.vars.SOMETHING_SECRET = 'x'; }],
    ['config.vars', c => { c.vars.COUNT = 3; }], ['config.vars', c => { delete c.vars; }],
    ['config.environment', c => { c.vars.TAP4SERVICE_ENVIRONMENT = 'production'; }], ['config.environment', c => { c.vars.TAP4SERVICE_RELEASE_SHA = 'b'.repeat(40); }],
    ['config.environment', c => { c.vars.TAP4SERVICE_ADMIN_HOST = 'example.test'; }], ['config.environment', c => { c.vars.TAP4SERVICE_DEPLOYMENT = 'prod-v1'; }], ['config.environment', c => { c.vars.TAP2SERVE_PRODUCTION = 'false'; }],
    ['config.local_flags', c => { c.vars.TAP2SERVE_LOCAL_DEV = 'true'; }], ['config.local_flags', c => { c.vars.AUTH_ALLOW_LOCAL_HTTP = 'true'; }], ['config.local_flags', c => { c.vars.TAP4SERVICE_LOCAL_TESTING = 'true'; }],
    ['config.shape', c => null],
  ];
  for (const [code, mutate] of cases) { const config = makeConfig('operations'); const replaced = mutate(config); await refuses(() => check(replaced === null ? null : config, 'operations'), code); }
  await refuses(() => check(makeConfig('operations'), 'operations', undefined, {inventory: undefined}), 'config.inputs');
  await refuses(() => check(makeConfig('operations'), 'operations', inventory(), {source: 'main'}), 'config.inputs');
  const noQueue = inventory(); noQueue.pilotResources.queues = [{name: policy.queue}];
  await refuses(() => check(makeConfig('operations'), 'operations', noQueue), 'config.inventory');
  const noBucket = inventory(); noBucket.pilotResources.buckets = [];
  await refuses(() => check(makeConfig('operations'), 'operations', noBucket), 'config.inventory');
  const noDb = inventory(); noDb.pilotResources.databases.pop();
  await refuses(() => check(makeConfig('operations'), 'operations', noDb), 'config.d1_inventory');
  const renamed = inventory(); renamed.pilotResources.databases[0].name = 'another';
  await refuses(() => check(makeConfig('operations'), 'operations', renamed), 'config.d1_inventory');
});

test('the validated object, not the sandbox file, is frozen; any change before use is detected', async () => {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'cfg-')), 'controller-final'), config = makeConfig('operations');
  const frozen = await freezeFinalConfig({config, dir});
  assert.equal(readFileSync(frozen.file, 'utf8'), JSON.stringify(config));
  assert.match(frozen.sha256, /^[a-f0-9]{64}$/);
  if (process.platform !== 'win32') assert.equal(statSync(frozen.file).mode & 0o222, 0, 'the frozen file is read-only');
  await assertFrozen(frozen);
  // An attacker with the same user id changes it between validation and use.
  chmodSync(frozen.file, 0o666);
  writeFileSync(frozen.file, JSON.stringify({...config, routes: [{pattern: 'example.test', custom_domain: true, zone_name: 'example.test'}]}));
  await refuses(() => assertFrozen(frozen), 'config.changed');
  writeFileSync(frozen.file, JSON.stringify(config)); if (process.platform !== 'win32') chmodSync(frozen.file, 0o444); await assertFrozen(frozen); // restoring exactly the validated bytes AND the read-only mode is fine
  if (process.platform !== 'win32') { chmodSync(frozen.file, 0o666); await refuses(() => assertFrozen(frozen), 'config.writable'); }
  rmSync(frozen.file); await refuses(() => assertFrozen(frozen), 'config.changed');
  await assert.rejects(() => freezeFinalConfig({config, dir: path.join(dir, 'home')}).then(f => freezeFinalConfig({config, dir: f.dir})), () => false).catch(() => {});
});

test('candidate code can only write places the frozen file does not depend on', async () => {
  // Locations a candidate (sandbox) process can reach: its scratch directory (including the rendered file it produced) and, if it were
  // compromised, the artifact tree. None of them is the frozen file's directory, and changing them never changes the frozen bytes.
  const work = mkdtempSync(path.join(os.tmpdir(), 'cand-')), scratch = path.join(work, 'controller-sandbox'), candidate = path.join(work, 'evidence', 'candidate'), dir = path.join(work, 'controller-final');
  for (const d of [scratch, candidate]) { mkdirSync(d, {recursive: true}); }
  const config = makeConfig('operations');
  writeFileSync(path.join(scratch, 'wrangler.local.jsonc'), JSON.stringify(config));
  const frozen = await freezeFinalConfig({config, dir});
  for (const d of [scratch, candidate]) assert(path.relative(d, frozen.file).startsWith('..'), 'the frozen file is outside every candidate-writable directory');
  writeFileSync(path.join(scratch, 'wrangler.local.jsonc'), JSON.stringify({...config, routes: [{pattern: 'example.test', custom_domain: true, zone_name: 'example.test'}]}));
  writeFileSync(path.join(scratch, 'wrangler.final.jsonc'), 'planted'); writeFileSync(path.join(scratch, '.dev.vars'), 'X=1');
  await assertFrozen(frozen);
  assert.equal(readFileSync(frozen.file, 'utf8'), JSON.stringify(config), 'candidate-side writes never reach the frozen bytes');
  // The one command line points at the frozen file only, and the real paths used by promote.mjs keep the directories disjoint.
  assert.equal(wranglerCommand({wrangler: '/w', frozen}).args.filter(a => a.endsWith('.jsonc')).join(), frozen.file);
  const text = readFileSync(new URL('../controller/promote.mjs', import.meta.url), 'utf8');
  assert.match(text, /finalDir = path\.join\(process\.env\.RUNNER_TEMP \|\| sourceDir, 'controller-final'\)/);
  assert.match(text, /scratch = path\.join\(process\.env\.RUNNER_TEMP \|\| sourceDir, 'controller-sandbox'\)/);
  assert(!/runSandboxed\(\{[^}]*finalDir/.test(text) && !/runPolicyInSandbox\(\{[^}]*finalDir/.test(text), 'the final directory is never handed to a sandbox as writable scratch');
});

test('Wrangler is given only the frozen file, from the controller directory, with one fixed command line', async () => {
  const frozen = {file: path.join(os.tmpdir(), 'final', 'wrangler.final.jsonc'), dir: path.join(os.tmpdir(), 'final'), home: path.join(os.tmpdir(), 'final', 'home'), sha256: 'a'.repeat(64)};
  const deploy = wranglerCommand({wrangler: '/w/wrangler.js', frozen, secretsFile: '/s/secrets.json'});
  assert.deepEqual(deploy.args, ['/w/wrangler.js', 'deploy', '--config', frozen.file, '--secrets-file', '/s/secrets.json']);
  assert.equal(deploy.cwd, frozen.dir); assert.equal(deploy.home, frozen.home);
  const dry = wranglerCommand({wrangler: '/w/wrangler.js', frozen, dryRunOutDir: '/o'});
  assert.deepEqual(dry.args, ['/w/wrangler.js', 'deploy', '--dry-run', '--outdir', '/o', '--config', frozen.file]);
  await refuses(() => wranglerCommand({wrangler: '/w/wrangler.js', frozen, dryRunOutDir: '/o', secretsFile: '/s'}), 'config.command');
  await refuses(() => wranglerCommand({wrangler: '', frozen}), 'config.command');
});

test('promote.mjs validates, freezes and re-checks before every Wrangler run, and never lets Wrangler read the sandbox file or the source tree', async () => {
  const text = readFileSync(new URL('../controller/promote.mjs', import.meta.url), 'utf8');
  const validate = text.indexOf('validateRenderedConfig('), freeze = text.indexOf('freezeFinalConfig('), dryCheck = text.indexOf('await unchanged();'), deployCheck = text.lastIndexOf('await unchanged();');
  assert(validate > 0 && freeze > validate && dryCheck > freeze && deployCheck > dryCheck, 'validate, then freeze, then re-check before each use');
  assert.equal((text.match(/wranglerCommand\(/g) || []).length, 2, 'the only two Wrangler invocations are built by wranglerCommand');
  assert(!text.includes("'--config', configFile") && !text.includes('wrangler.local.jsonc\'), \'--config'), 'the sandbox file is never passed to Wrangler');
  assert(!/cwd:\s*sourceDir/.test(text), 'Wrangler never runs from the source tree (no .env, no project config)');
  assert.match(text, /treeDigest\(candidateDir\) === env\.CANDIDATE_TREE_SHA256/, 'the artifact is re-hashed immediately before use');
});
