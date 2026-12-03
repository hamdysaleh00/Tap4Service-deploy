// The rendered Wrangler configuration is produced by private code (inside the sandbox) and then deployed with the Cloudflare
// token. The sandbox protects confidentiality, not integrity, so this module re-checks the rendered configuration against what
// the (pinned) first-pilot policy allows, before anything is deployed or compiled: account, Worker, the four exact Custom Domains,
// exact bindings and resource names, exact per-phase Durable Objects, migrations, Cron and Queue consumer, no extra products.
// Every refusal is a fixed code.
import {chmod, mkdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {Refusal, sha256} from './evidence.mjs';

const need = (ok, code) => { if (!ok) throw new Refusal(code); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = value => (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : null);
const ALLOWED_TOP = ['account_id', 'assets', 'compatibility_date', 'compatibility_flags', 'd1_databases', 'durable_objects', 'find_additional_modules', 'main', 'migrations', 'name', 'no_bundle',
  'observability', 'preview_urls', 'queues', 'r2_buckets', 'ratelimits', 'routes', 'rules', 'triggers', 'vars', 'workers_dev'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KDF = {name: 'AUTH_KDF', class_name: 'AuthKdf'}, HUB = {name: 'REALTIME_HUB', class_name: 'RealtimeHub'};
const KDF_MIGRATION = {tag: 'auth-kdf-v1', new_sqlite_classes: ['AuthKdf']}, HUB_MIGRATION = {tag: 'realtime-v1', new_sqlite_classes: ['RealtimeHub']};
const BACKGROUND = phase => ['operations', 'acceptance'].includes(phase);

export function validateRenderedConfig(config, {policy, phase, root, source, inventory}) {
  need(config && typeof config === 'object' && !Array.isArray(config), 'config.shape');
  need(Object.keys(config).every(key => ALLOWED_TOP.includes(key)), 'config.keys');
  need(config.account_id === policy.accountId && config.name === policy.worker, 'config.identity');
  need(same(config.compatibility_flags, ['nodejs_compat']) && /^\d{4}-\d\d-\d\d$/.test(config.compatibility_date || ''), 'config.runtime');
  need(config.workers_dev === false && config.preview_urls === false, 'config.public_urls');
  // Exactly the four approved Custom Domains in the approved zone: no apex, wildcard or extra host (the landing site stays untouched).
  need(typeof source === 'string' && /^[a-f0-9]{40}$/.test(source) && inventory && typeof inventory === 'object', 'config.inputs');
  const routes = Array.isArray(config.routes) ? config.routes : [];
  need(routes.length === policy.customDomains.length && routes.every(r => same(keysOf(r), ['custom_domain', 'pattern', 'zone_name']) && r.custom_domain === true && r.zone_name === policy.zone)
    && same(routes.map(r => r.pattern).sort(), [...policy.customDomains].sort()), 'config.routes');
  const d1 = Array.isArray(config.d1_databases) ? config.d1_databases : [];
  const expectedD1 = {MASTER_DB: policy.masterName, ...policy.slots};
  need(d1.length === Object.keys(expectedD1).length && d1.every(d => expectedD1[d.binding] === d.database_name && UUID.test(d.database_id || '')) && new Set(d1.map(d => d.binding)).size === d1.length, 'config.d1');
  // The identities in the config must also match the live account inventory the owner generated separately (same name AND id).
  const found = inventory.pilotResources || {};
  need(Array.isArray(found.databases) && d1.every(d => found.databases.some(x => x?.name === d.database_name && String(x?.id).toLowerCase() === d.database_id.toLowerCase())), 'config.d1_inventory');
  need(Array.isArray(found.buckets) && found.buckets.some(b => b?.name === policy.backupBucket) && Array.isArray(found.queues) && found.queues.some(q => q?.name === policy.queue) && found.queues.some(q => q?.name === policy.deadLetterQueue), 'config.inventory');
  need(Array.isArray(config.r2_buckets) && config.r2_buckets.length === 1 && config.r2_buckets[0].binding === 'TENANT_BACKUPS' && config.r2_buckets[0].bucket_name === policy.backupBucket && keysOf(config.r2_buckets[0]).length === 2, 'config.r2');
  const producers = config.queues?.producers, consumers = config.queues?.consumers;
  need(same(keysOf(config.queues), ['consumers', 'producers']) && same(producers, [{binding: 'RECOVERY_QUEUE', queue: policy.queue}]), 'config.queues');
  if (BACKGROUND(phase)) {
    need(Array.isArray(consumers) && consumers.length === 1 && consumers[0].queue === policy.queue && consumers[0].dead_letter_queue === policy.deadLetterQueue
      && keysOf(consumers[0]).every(k => ['dead_letter_queue', 'max_batch_size', 'max_concurrency', 'max_retries', 'queue'].includes(k)), 'config.consumer');
    need(same(config.triggers, {crons: ['*/5 * * * *']}), 'config.cron');
  } else {
    need(same(consumers, []) && same(config.triggers, {crons: []}), 'config.background');
  }
  // Durable Objects and their migrations, per phase, local to this Worker.
  const expectedDo = phase === 'enrollment' ? [KDF] : BACKGROUND(phase) ? [KDF, HUB] : null;
  const expectedMigrations = phase === 'enrollment' ? [KDF_MIGRATION] : BACKGROUND(phase) ? [KDF_MIGRATION, HUB_MIGRATION] : null;
  if (expectedDo) need(same(config.durable_objects, {bindings: expectedDo}) && same(config.migrations, expectedMigrations), 'config.durable_objects');
  else need(config.durable_objects === undefined && config.migrations === undefined, 'config.durable_objects');
  // Built bytes and static assets are exactly the verified artifact.
  need(config.main === path.join(root, 'dist/server/index.js') && keysOf(config.assets)?.join() === 'binding,directory,run_worker_first' && config.assets.binding === 'ASSETS'
    && config.assets.directory === path.join(root, 'dist/client') && config.assets.run_worker_first === true, 'config.artifact');
  const vars = config.vars && typeof config.vars === 'object' ? config.vars : null;
  need(vars && Object.values(vars).every(v => typeof v === 'string') && !Object.keys(vars).some(k => /TOKEN|SECRET|PASSWORD|KEYRING|API_KEY|_KEY$/.test(k)), 'config.vars');
  need(vars.TAP4SERVICE_ENVIRONMENT === 'staging' && vars.TAP4SERVICE_DEPLOYMENT === policy.deployment && vars.TAP4SERVICE_RELEASE_SHA === source
    && vars.TAP4SERVICE_ADMIN_HOST === policy.adminHost && vars.TAP4SERVICE_PRIMARY_DOMAIN === policy.primaryDomain && vars.TAP2SERVE_PRODUCTION === 'true', 'config.environment');
  need(['TAP2SERVE_LOCAL_DEV', 'AUTH_ALLOW_LOCAL_HTTP', 'TAP4SERVICE_LOCAL_TESTING'].every(k => vars[k] === undefined || vars[k] === 'false'), 'config.local_flags');
}

// ---- The exact configuration Wrangler consumes ------------------------------------------------------------------------------
// The sandbox wrote the rendered file; a different file is deployed. The parent serializes the object it VALIDATED into a new,
// read-only file in a directory only this process controls, records its SHA-256, and hands Wrangler that file only. Wrangler also
// runs from that directory, so no `.env`, `.dev.vars` or project configuration of the source tree can influence it.
export async function freezeFinalConfig({config, dir}) {
  await rm(dir, {recursive: true, force: true});
  await mkdir(path.join(dir, 'home'), {recursive: true, mode: 0o755});
  const file = path.join(dir, 'wrangler.final.jsonc'), text = JSON.stringify(config);
  await writeFile(file, text, {flag: 'wx', mode: 0o444});
  await chmod(file, 0o444);
  return {file, dir, home: path.join(dir, 'home'), sha256: sha256(Buffer.from(text, 'utf8'))};
}
// Called immediately before every use of the file (the sandboxed dry run and the real deployment).
export async function assertFrozen(frozen) {
  let bytes, info;
  try { bytes = await readFile(frozen.file); info = await stat(frozen.file); } catch { throw new Refusal('config.changed'); }
  need(sha256(bytes) === frozen.sha256, 'config.changed');
  need(process.platform === 'win32' || (info.mode & 0o222) === 0, 'config.writable');
}
// The only command line Wrangler is ever given by the controller.
export function wranglerCommand({wrangler, frozen, secretsFile, dryRunOutDir}) {
  need(typeof wrangler === 'string' && wrangler.length > 0 && !(dryRunOutDir && secretsFile), 'config.command');
  const args = [wrangler, 'deploy', ...(dryRunOutDir ? ['--dry-run', '--outdir', dryRunOutDir] : []), '--config', frozen.file, ...(secretsFile ? ['--secrets-file', secretsFile] : [])];
  return {args, cwd: frozen.dir, home: frozen.home};
}
