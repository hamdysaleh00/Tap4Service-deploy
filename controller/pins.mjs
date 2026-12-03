// The controller reuses the source repository's release policy modules unchanged. To keep
// a commit that weakens them from being trusted by accident, the exact bytes of the
// policy-critical files are pinned here. A new candidate whose release tooling differs
// fails closed until the owner reviews the difference and commits new pins.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Refusal, sha256} from './evidence.mjs';

export const PINNED_FILES = Object.freeze([
  'scripts/promote-release.mjs', 'scripts/release-artifact.mjs', 'scripts/infrastructure-config.mjs', 'scripts/worker-secret-delivery.mjs',
  'lib/release-policy.mjs', 'lib/release-config.mjs', 'lib/first-deployment-pilot.mjs', 'lib/initial-staging.mjs', 'lib/release-smoke.mjs',
  'config/infrastructure/first-deployment-pilot.policy.json',
  // Modules the policy chain imports (static import closure of the files above). Application logic that
  // is only reachable through them (domain-core, dedicated-schema) is not pinned: it changes with every
  // application commit and is covered by the exact-SHA qualification instead.
  'lib/infrastructure-manifest.mjs', 'lib/tenant-routing.mjs', 'lib/release-checks.mjs', 'lib/auth-kdf-config.mjs',
  'scripts/prepare-staging.mjs', 'scripts/source-fingerprint.mjs', 'config/migrations.json', 'config/wrangler.dedicated.example.jsonc',
]);
const normalize = buffer => Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n'));
export async function computePins(sourceDir) {
  const pins = {};
  for (const file of PINNED_FILES) pins[file] = sha256(normalize(await readFile(path.join(sourceDir, file))));
  return pins;
}
export async function checkPins(sourceDir, pins) {
  const expected = pins?.files;
  if (!expected || Object.keys(expected).sort().join() !== [...PINNED_FILES].sort().join()) throw new Refusal('pins.shape');
  let actual;
  try { actual = await computePins(sourceDir); } catch { throw new Refusal('pins.unreadable'); }
  for (const file of PINNED_FILES) if (actual[file] !== expected[file]) throw new Refusal('pins.mismatch');
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // Prints pins for a checked-out candidate so the owner can review and commit them.
  const [command, dir] = process.argv.slice(2);
  if (command !== 'print' || !dir) throw new Error('Usage: node controller/pins.mjs print <source checkout>');
  console.log(JSON.stringify({reference: 'set the reviewed commit SHA here', files: await computePins(dir)}, null, 2));
}
