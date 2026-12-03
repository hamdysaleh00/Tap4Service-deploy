// The sandbox around private source code: launch arguments, result validation, the child's own isolation
// self-test, tamper detection, and the guarantee that a dry run never loads private code in this process.
// The kernel-level isolation itself (user, network namespace) can only be shown on a Linux runner; these
// tests prove everything around it, and the child refuses to run when it finds itself not isolated.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {SANDBOX_UID, makeTraversable, runSandboxed, sandboxArgv} from '../controller/sandbox.mjs';
import {runChild} from '../controller/policy-child.mjs';
import {runPolicyInSandbox, validateResult} from '../controller/run-policy.mjs';
import {canonicalReason} from '../controller/log.mjs';
import {Refusal} from '../controller/evidence.mjs';
import {refuses, tmp, writeTree} from './helpers.mjs';

const good = {ok: true, releasePhase: 'transport', manifestHash: 'a'.repeat(64), topologyHash: 'b'.repeat(64), pilot: true, hasFixtures: false};

test('launch arguments: unprivileged user, empty network namespace, empty environment, no inherited secrets', async () => {
  const argv = sandboxArgv({node: '/usr/bin/node', script: '/w/policy-child.mjs', args: ['/s/in.json', '/s/out.json'], scratch: '/s'});
  assert.deepEqual(argv.slice(0, 11), ['-n', 'unshare', '--net', '--', 'setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', '--no-new-privs', '--', 'env']);
  assert(argv.includes('-i') && argv.indexOf('-i') === argv.indexOf('env') + 1, 'env -i clears the environment');
  assert.deepEqual(argv.slice(-4), ['/usr/bin/node', '/w/policy-child.mjs', '/s/in.json', '/s/out.json']);
  assert(argv.includes('HOME=/s') && argv.includes('TMPDIR=/s'));
  for (const entry of argv.filter(a => a.includes('='))) assert(!/TOKEN|SECRET|KEY|GITHUB_|ACTIONS_|CLOUDFLARE|OPS_|STAGING_/.test(entry.split('=')[0]) || entry.startsWith('GIT_CONFIG_KEY'), entry);
  assert.equal(SANDBOX_UID, 65534);
  assert.throws(() => sandboxArgv({node: '', script: 'x', scratch: 's'}), e => e instanceof Refusal && e.code === 'sandbox.argv');
});

test('runSandboxed: Linux only, parent secrets never reach the launcher, output is discarded', async () => {
  process.env.CLOUDFLARE_API_TOKEN = 'cf-secret-not-real'; process.env.GITHUB_TOKEN = 'ghs_not_real';
  try {
    const calls = [];
    const spawn = (cmd, args, options) => { calls.push({cmd, args, options}); return {status: 0}; };
    assert.equal(runSandboxed({script: '/w/c.mjs', args: ['a', 'b'], scratch: '/s', cwd: '/src'}, {spawn, platform: 'linux', parentPath: '/usr/bin'}), 0);
    assert.equal(calls[0].cmd, 'sudo');
    assert.equal(calls[0].options.stdio, 'ignore');
    assert.deepEqual(calls[0].options.env, {PATH: '/usr/bin'});
    assert.equal(calls[0].options.cwd, '/src');
    assert(!JSON.stringify(calls).includes('cf-secret-not-real') && !JSON.stringify(calls).includes('ghs_not_real'));
    assert.throws(() => runSandboxed({script: 's', args: [], scratch: 's', cwd: '.'}, {platform: 'win32', spawn}), e => e.code === 'sandbox.platform');
    assert.throws(() => runSandboxed({script: 's', args: [], scratch: 's', cwd: '.'}, {platform: 'darwin', spawn}), e => e.code === 'sandbox.platform');
    assert.equal(runSandboxed({script: 's', args: [], scratch: 's', cwd: '.'}, {spawn: () => ({status: null}), platform: 'linux'}), -1);
  } finally { delete process.env.CLOUDFLARE_API_TOKEN; delete process.env.GITHUB_TOKEN; }
});

test('directory traversal: search permission is added only where missing, and failure is refused', async () => {
  const calls = [];
  const spawn = (cmd, args) => { calls.push([cmd, ...args]); return {status: 0}; };
  makeTraversable(['/a/b/c'], {spawn, stat: () => ({mode: 0o40755})});
  assert.equal(calls.length, 0);
  makeTraversable(['/a/b'], {spawn, stat: dir => ({mode: dir === path.resolve('/a') ? 0o40750 : 0o40755})});
  assert.deepEqual(calls, [['sudo', '-n', 'chmod', 'o+x', path.resolve('/a')]]);
  assert.throws(() => makeTraversable(['/a'], {spawn: () => ({status: 1}), stat: () => ({mode: 0o40750})}), e => e.code === 'sandbox.unreadable');
  assert.throws(() => makeTraversable(['/a'], {spawn, stat: () => { throw new Error('ENOENT'); }}), e => e.code === 'sandbox.unreadable');
});

test('results from the sandbox are validated strictly and failure reasons are never echoed', async () => {
  assert.deepEqual(validateResult(good), good);
  await refuses(() => validateResult({...good, extra: 'x'}), 'child.result');
  await refuses(() => validateResult({...good, releasePhase: 'production'}), 'child.result');
  await refuses(() => validateResult({...good, manifestHash: 'short'}), 'child.result');
  await refuses(() => validateResult({...good, pilot: false}), 'child.result');
  await refuses(() => validateResult({...good, hasFixtures: 'yes'}), 'child.result');
  await refuses(() => validateResult(null), 'child.result');
  await refuses(() => validateResult([good]), 'child.result');
  await refuses(() => validateResult({ok: false, reason: 'Financial deployment hold: owner clearance'}), 'Financial deployment hold');
  await refuses(() => validateResult({ok: false, reason: 'sandbox.network'}), 'sandbox.network');
  // Private code cannot smuggle data through the reason text.
  await refuses(() => validateResult({ok: false, reason: 'the account is 0123456789abcdef0123456789abcdef'}), 'child.reason');
  await refuses(() => validateResult({ok: false, reason: 'policy.error.TypeError ' + 'x'.repeat(100)}), 'child.reason');
  await refuses(() => validateResult({ok: false, reason: 'x', extra: 1}), 'child.result');
  assert.equal(canonicalReason(undefined), 'child.reason');
  assert.equal(canonicalReason('Missing topology'), 'Missing ');
});

test('the child proves it is isolated before it reads anything', async () => {
  const dir = await tmp('child-'), inputFile = path.join(dir, 'in.json'), resultFile = path.join(dir, 'out.json');
  await writeFile(inputFile, JSON.stringify({root: dir, scratch: dir}));
  const read = async () => JSON.parse(await readFile(resultFile, 'utf8'));
  assert.equal(await runChild({inputFile, resultFile, sourceDir: dir, probe: async () => true, uid: 65534}), 1);
  assert.deepEqual(await read(), {ok: false, reason: 'sandbox.network'});
  assert.equal(await runChild({inputFile, resultFile, sourceDir: dir, probe: async () => false, uid: 1000}), 1);
  assert.deepEqual(await read(), {ok: false, reason: 'sandbox.uid'});
  assert.equal(await runChild({inputFile, resultFile, sourceDir: dir, probe: async () => false, uid: undefined}), 1);
  assert.deepEqual(await read(), {ok: false, reason: 'sandbox.uid'});
  for (const name of ['GITHUB_TOKEN', 'CLOUDFLARE_API_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'GITHUB_ENV']) {
    process.env[name] = 'x';
    try { assert.equal(await runChild({inputFile, resultFile, sourceDir: dir, probe: async () => false, uid: 65534}), 1); assert.deepEqual(await read(), {ok: false, reason: 'sandbox.environment'}); }
    finally { delete process.env[name]; }
  }
  // Isolated, but the source is not readable or lacks the modules: refused with a fixed reason.
  assert.equal(await runChild({inputFile, resultFile, sourceDir: path.join(dir, 'missing'), probe: async () => false, uid: 65534}), 1);
  assert.deepEqual(await read(), {ok: false, reason: 'sandbox.unreadable'});
  assert.equal(await runChild({inputFile, resultFile, sourceDir: dir, probe: async () => false, uid: 65534}), 1);
  assert.match((await read()).reason, /^policy\.error\./);
});

async function harness(behaviour) {
  const scratch = await tmp('scratch-'), controllerDir = await tmp('ctl-'), evidenceDir = await tmp('ev-'), sourceDir = await tmp('src-');
  await writeTree(controllerDir, {'promote.mjs': 'x'}); await writeTree(evidenceDir, {'evidence.json': '{}', 'candidate/manifest.json': '{}'});
  const calls = [];
  const spawn = (cmd, args) => { calls.push([cmd, ...args]); return behaviour({args, scratch, controllerDir, evidenceDir}); };
  const run = () => runPolicyInSandbox({input: {source: 'a'.repeat(40), records: {topologies: '{"secret":"record"}'}}, scratch, sourceDir, controllerDir, evidenceDir, spawn, platform: 'linux', stat: () => ({mode: 0o40755})});
  return {run, calls, scratch};
}
const resultPath = args => args.at(-1);

test('parent: a valid child result is accepted and the sandbox is the only place records are handed to', async () => {
  const h = await harness(({args}) => { writeFileSync(resultPath(args), JSON.stringify(good)); return {status: 0}; });
  const result = await h.run();
  assert.deepEqual(result, good);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].slice(0, 4), ['sudo', '-n', 'unshare', '--net']);
  assert(!h.calls[0].join(' ').includes('record'), 'records travel in the input file, never on the command line');
  const input = JSON.parse(await readFile(path.join(h.scratch, 'input.json'), 'utf8'));
  assert.equal(input.records.topologies, '{"secret":"record"}');
});

test('parent: failures from the sandbox fail closed', async () => {
  let h = await harness(({args}) => { writeFileSync(resultPath(args), JSON.stringify({ok: false, reason: 'First staging pilot: inventory'})); return {status: 1}; });
  await refuses(() => h.run(), 'First staging pilot');
  h = await harness(() => ({status: 1}));
  await refuses(() => h.run(), 'child.crashed');
  h = await harness(() => ({status: 0}));
  await refuses(() => h.run(), 'child.result');
  h = await harness(({args}) => { writeFileSync(resultPath(args), 'not json'); return {status: 0}; });
  await refuses(() => h.run(), 'child.result');
  h = await harness(({args}) => { writeFileSync(resultPath(args), JSON.stringify(good)); return {status: 1}; });
  await refuses(() => h.run(), 'child.status');
});

test('parent: any change to the controller or the evidence made by the sandbox is detected', async () => {
  let h = await harness(({args, controllerDir}) => { writeFileSync(path.join(controllerDir, 'promote.mjs'), 'tampered'); writeFileSync(resultPath(args), JSON.stringify(good)); return {status: 0}; });
  await refuses(() => h.run(), 'sandbox.tamper');
  h = await harness(({args, evidenceDir}) => { mkdirSync(path.join(evidenceDir, 'candidate/dist'), {recursive: true}); writeFileSync(path.join(evidenceDir, 'candidate/dist/x.js'), 'extra'); writeFileSync(resultPath(args), JSON.stringify(good)); return {status: 0}; });
  await refuses(() => h.run(), 'sandbox.tamper');
  h = await harness(({args, controllerDir}) => { writeFileSync(path.join(controllerDir, 'new.mjs'), 'planted'); writeFileSync(resultPath(args), JSON.stringify({ok: false, reason: 'release.flags'})); return {status: 1}; });
  await refuses(() => h.run(), 'sandbox.tamper');
});

test('a dry run never loads private code in the credentialed controller process', async () => {
  const text = await readFile(new URL('../controller/promote.mjs', import.meta.url), 'utf8');
  // Private CODE modules (.mjs) are never loaded here. Reading the pinned pilot-policy JSON data file is allowed: the config guard needs it.
  for (const privateModule of ['release-policy.mjs', 'infrastructure-config.mjs', 'first-deployment-pilot.mjs', 'release-config.mjs', 'release-artifact.mjs', 'release-smoke.mjs', 'initial-staging.mjs'])
    assert(!text.includes(privateModule), privateModule + ' is loaded only inside the sandbox');
  const dry = text.indexOf('if (dryRun) {'), firstLoad = text.indexOf("load('scripts/worker-secret-delivery.mjs')");
  assert(dry > 0 && firstLoad > dry, 'the only private import (secret-file plumbing) comes after the dry-run return');
  assert.match(text.slice(dry, firstLoad), /return;/);
  const child = await readFile(new URL('../controller/policy-child.mjs', import.meta.url), 'utf8');
  assert(!/GITHUB_TOKEN\]|CLOUDFLARE_API_TOKEN\]/.test(child.replace(/process\.env\.GITHUB_TOKEN|process\.env\.CLOUDFLARE_API_TOKEN/g, '')), 'the child only checks that credentials are absent');
  assert(!/fetch\(/.test(child.replace('await fetch(\'https://api.github.com/\'', '')), 'the only request the child makes is its own isolation probe');
});

test('after the deployment command returns, the credentialed process drops the Cloudflare token and the secret bundle', async () => {
  const text = await readFile(new URL('../controller/promote.mjs', import.meta.url), 'utf8');
  const deploy = text.indexOf('wranglerCommand({wrangler, frozen, secretsFile'), drop = text.indexOf('delete env.CLOUDFLARE_API_TOKEN'), probes = text.indexOf("const origin = 'https://'");
  assert(deploy > 0 && drop > deploy && drop < probes, 'the token is dropped right after the deploy, before any probe');
  assert(text.includes('delete env.STAGING_WORKER_SECRETS_JSON'));
  // The token reaches exactly one child: wrangler deploy, with a minimal environment.
  assert.equal((text.match(/CLOUDFLARE_API_TOKEN: env\.CLOUDFLARE_API_TOKEN/g) || []).length, 1);
});
