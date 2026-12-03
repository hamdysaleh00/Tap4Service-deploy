// The two entry points, run as real processes with unusable input: they must refuse with a
// fixed reason, exit non-zero, and print nothing but one sanitized line. Neither reaches
// private code or the network, because the first guard fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {goodEnv} from './helpers.mjs';

const script = name => fileURLToPath(new URL('../controller/' + name, import.meta.url));
const run = (name, env) => spawnSync(process.execPath, [script(name)], {env: {PATH: process.env.PATH, ...env}, encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url))});

for (const [name, expected] of [['preflight.mjs', 'dispatch.actor'], ['promote.mjs', 'dispatch.actor']]) {
  test(name + ' refuses an unauthorized dispatch, exits 1 and prints one sanitized line', () => {
    const secret = 'github_pat_' + 'Q'.repeat(40);
    const result = run(name, {...goodEnv({GITHUB_ACTOR: 'mallory'}), SOURCE_READ_TOKEN: secret, CLOUDFLARE_API_TOKEN: 'cf-' + 'z'.repeat(40), RELEASE_TOPOLOGIES_JSON: '{"accountId":"0123456789abcdef0123456789abcdef"}'});
    assert.equal(result.status, 1);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), {event: 'refused', ok: false, reason: expected});
    assert.equal(result.stderr, '');
    for (const leak of [secret, 'cf-zzzz', '01234567', 'mallory']) assert(!result.stdout.includes(leak) && !result.stderr.includes(leak));
  });
  test(name + ' refuses when dispatched from the wrong event', () => {
    const result = run(name, goodEnv({GITHUB_EVENT_NAME: 'pull_request_target'}));
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout.trim()).reason, 'dispatch.event');
  });
}
