// Parent side of the sandboxed policy chain: prepares the scratch directory and input, runs the child
// in the sandbox, validates its result strictly, and checks that nothing it could write to has changed.
import {chmod, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PHASES} from './policy.mjs';
import {Refusal, treeDigest} from './evidence.mjs';
import {makeTraversable, runSandboxed} from './sandbox.mjs';
import {canonicalReason} from './log.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HEX64 = /^[a-f0-9]{64}$/;
const need = (ok, code) => { if (!ok) throw new Refusal(code); };

export async function prepareScratch(scratch) {
  await rm(scratch, {recursive: true, force: true});
  await mkdir(scratch, {recursive: true});
  await chmod(scratch, 0o777); // the sandbox user must write its result and rendered configuration here
}
// Strict schema: unknown keys, wrong types or an unexpected phase are refused.
export function validateResult(result) {
  need(result && typeof result === 'object' && !Array.isArray(result), 'child.result');
  if (result.ok === false) {
    const keys = Object.keys(result).sort().join();
    need(keys === 'ok,reason' && typeof result.reason === 'string', 'child.result');
    throw new Refusal(canonicalReason(result.reason)); // mapped to a fixed vocabulary, never echoed
  }
  need(result.ok === true && Object.keys(result).sort().join() === 'hasFixtures,manifestHash,ok,pilot,releasePhase,topologyHash', 'child.result');
  need(PHASES.includes(result.releasePhase) && HEX64.test(result.manifestHash) && HEX64.test(result.topologyHash) && result.pilot === true && typeof result.hasFixtures === 'boolean', 'child.result');
  return result;
}
export async function runPolicyInSandbox({input, scratch, sourceDir, controllerDir = here, evidenceDir, spawn, platform, stat}) {
  await prepareScratch(scratch);
  const inputFile = path.join(scratch, 'input.json'), resultFile = path.join(scratch, 'result.json');
  await writeFile(inputFile, JSON.stringify({...input, scratch}), {mode: 0o644});
  makeTraversable([sourceDir, evidenceDir, scratch, controllerDir], {spawn, stat});
  const watched = [[controllerDir, await treeDigest(controllerDir)], [evidenceDir, await treeDigest(evidenceDir)]];
  const status = runSandboxed({script: path.join(here, 'policy-child.mjs'), args: [inputFile, resultFile], scratch, cwd: sourceDir}, {spawn, platform});
  // Whatever the exit status, the protected directories must be exactly as they were.
  for (const [dir, digest] of watched) need(await treeDigest(dir) === digest, 'sandbox.tamper');
  let raw;
  try { raw = JSON.parse(await readFile(resultFile, 'utf8')); } catch { throw new Refusal(status === 0 ? 'child.result' : 'child.crashed'); }
  need(status === 0 || raw?.ok === false, 'child.status');
  return validateResult(raw);
}
