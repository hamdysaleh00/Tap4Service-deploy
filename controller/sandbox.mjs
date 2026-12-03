// Runs private source code in a sandbox: a separate unprivileged user, a network namespace with no
// interfaces, an empty environment and discarded output. The private code therefore cannot read the
// runner user's processes or files (including the file-command paths that feed GITHUB_ENV and the
// step summary), cannot send anything over the network, and cannot write to the public log.
// Requires a Linux runner with passwordless sudo (GitHub-hosted ubuntu-24.04). Anywhere else it refuses.
import {spawnSync} from 'node:child_process';
import {statSync} from 'node:fs';
import path from 'node:path';
import {Refusal} from './evidence.mjs';

export const SANDBOX_UID = 65534; // nobody
export function sandboxArgv({node, script, args = [], scratch}) {
  if (![node, script, scratch, ...args].every(v => typeof v === 'string' && v.length > 0 && !v.includes('\0'))) throw new Refusal('sandbox.argv');
  return ['-n', 'unshare', '--net', '--', 'setpriv', '--reuid=' + SANDBOX_UID, '--regid=' + SANDBOX_UID, '--clear-groups', '--no-new-privs', '--',
    'env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=' + scratch, 'TMPDIR=' + scratch, 'NODE_ENV=production', 'CI=1', 'WRANGLER_SEND_METRICS=false',
    // The checkout belongs to another user; allow git to read it for the ancestry checks.
    'GIT_CONFIG_COUNT=1', 'GIT_CONFIG_KEY_0=safe.directory', 'GIT_CONFIG_VALUE_0=*', node, script, ...args];
}
// Returns the exit status. Output is discarded, never relayed to the log.
export function runSandboxed({node = process.execPath, script, args, scratch, cwd, timeoutMs = 600000}, {spawn = spawnSync, platform = process.platform, parentPath = process.env.PATH} = {}) {
  if (platform !== 'linux') throw new Refusal('sandbox.platform');
  const result = spawn('sudo', sandboxArgv({node, script, args, scratch}), {cwd, stdio: 'ignore', timeout: timeoutMs, env: {PATH: parentPath}});
  return result?.status ?? -1;
}
// The sandbox user needs execute (search) permission on every directory above the files it must read.
// Home directories on some images are not world-searchable; add search permission only, never read or write.
export function makeTraversable(paths, {spawn = spawnSync, stat = statSync} = {}) {
  const dirs = new Set();
  for (const p of paths) for (let d = path.resolve(p); ; d = path.dirname(d)) { dirs.add(d); if (path.dirname(d) === d) break; }
  for (const dir of dirs) {
    let mode; try { mode = stat(dir).mode; } catch { throw new Refusal('sandbox.unreadable'); }
    if ((mode & 0o001) === 0 && spawn('sudo', ['-n', 'chmod', 'o+x', dir], {stdio: 'ignore', env: {PATH: process.env.PATH}}).status !== 0) throw new Refusal('sandbox.unreadable');
  }
}
