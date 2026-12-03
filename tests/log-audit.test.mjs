import test from 'node:test';
import assert from 'node:assert/strict';
import {logLine, publicReason, sanitize, wranglerSummary} from '../controller/log.mjs';
import {evaluateSettings} from '../controller/audit-settings.mjs';
import {CONTROLLER_REPO, OWNER, OWNER_ID, SOURCE_BRANCH} from '../controller/policy.mjs';
import {SHA} from './helpers.mjs';

test('sanitized logs drop unknown keys and redact tokens, paths and long values', () => {
  const secret = 'github_pat_' + 'A1b2'.repeat(10), longValue = 'Zm9vYmFy'.repeat(8);
  const line = logLine({event: 'refused', reason: 'failed at C:\\Users\\Someone\\private\\src\\file.ts with ' + secret + ' and /home/runner/work/source/lib/x.mjs ' + longValue + ' Bearer abc.def', password: 'hunter2', token: secret, topology: '{"accountId":"x"}', sha: SHA, ok: false});
  const parsed = JSON.parse(line);
  assert.deepEqual(Object.keys(parsed).sort(), ['event', 'ok', 'reason', 'sha']);
  for (const leak of [secret, longValue, 'Someone', 'hunter2', 'accountId', '/home/runner', 'abc.def']) assert(!line.includes(leak), leak);
  assert.equal(parsed.sha, SHA, 'a full commit SHA is allowed through');
  assert(sanitize('x'.repeat(500)).length <= 160);
  assert.equal(sanitize('line one\nline two'), 'line one line two');
});

test('Wrangler output is reduced to an allowlist of lines', () => {
  const output = ['\u001b[32mUploaded t4s-worker (3.5 sec)\u001b[0m', 'Your Worker has access to the following bindings:', 'env.TENANT_PILOT_A (11111111-2222-4333-8444-555555555555)  D1 Database',
    'Deployed t4s-worker triggers (2.0 sec)', '  https://admin.staging.example.org', 'Current Version ID: aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'Total Upload: 1.17 KiB / gzip: 0.63 KiB', 'CLOUDFLARE_API_TOKEN=abc'].join('\n');
  const lines = wranglerSummary(output);
  assert.equal(lines.length, 4);
  for (const line of lines) assert(/^(Total Upload:|Uploaded |Deployed |Current Version ID:)/.test(line));
  assert(!lines.join('\n').includes('11111111') && !lines.join('\n').includes('CLOUDFLARE'));
  assert.deepEqual(wranglerSummary(undefined), []);
});

const good = () => ({
  repo: {ok: true, data: {full_name: CONTROLLER_REPO, private: false, fork: false, default_branch: SOURCE_BRANCH, has_issues: false, has_wiki: false}},
  environment: {ok: true, data: {can_admins_bypass: false, protection_rules: [{type: 'required_reviewers', reviewers: [{type: 'User', reviewer: {login: OWNER, id: OWNER_ID}}]}], deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}}},
  branchPolicies: {ok: true, data: {branch_policies: [{name: SOURCE_BRANCH, type: 'branch'}]}},
  environmentSecrets: {ok: true, data: {secrets: [{name: 'SOURCE_READ_TOKEN'}, {name: 'CLOUDFLARE_API_TOKEN'}]}},
  repoSecrets: {ok: true, data: {total_count: 0, secrets: []}}, collaborators: {ok: true, data: [{login: OWNER}]},
  actions: {ok: true, data: {enabled: true, allowed_actions: 'selected'}}, workflowPermissions: {ok: true, data: {default_workflow_permissions: 'read', can_approve_pull_request_reviews: false}},
  forkApproval: {ok: true, data: {approval_policy: 'all_external_contributors'}}, hooks: {ok: true, data: []}, keys: {ok: true, data: []},
  rulesets: {ok: true, data: [{enforcement: 'active', target: 'branch'}]}, pages: {ok: false, status: 404},
});
const failing = snapshot => evaluateSettings(snapshot).filter(c => !c.ok).map(c => c.check);

test('settings audit: the intended configuration passes every check', () => {
  const checks = evaluateSettings(good());
  assert.equal(checks.length, 17);
  assert.deepEqual(failing(good()), []);
});

test('settings audit: each weakened control, and each unreadable control, fails', () => {
  const weaken = {
    'repository identity and public visibility': s => { s.repo.data.private = true; },
    ['default branch is ' + SOURCE_BRANCH]: s => { s.repo.data.default_branch = 'main'; },
    'environment has exactly the owner as reviewer': s => { s.environment.data.protection_rules[0].reviewers.push({type: 'User', reviewer: {login: 'other', id: 1}}); },
    'environment admin bypass disabled': s => { s.environment.data.can_admins_bypass = true; },
    'environment allows only the controller branch': s => { s.branchPolicies.data.branch_policies.push({name: 'main', type: 'branch'}); },
    'environment secrets are all expected names': s => { s.environmentSecrets.data.secrets.push({name: 'UNEXPECTED'}); },
    'environment holds the source read token': s => { s.environmentSecrets.data.secrets = [{name: 'CLOUDFLARE_API_TOKEN'}]; },
    'no repository-level secrets': s => { s.repoSecrets.data.total_count = 1; },
    'owner is the only collaborator': s => { s.collaborators.data.push({login: 'friend'}); },
    'only selected actions are allowed': s => { s.actions.data.allowed_actions = 'all'; },
    'default workflow token is read-only and cannot approve pull requests': s => { s.workflowPermissions.data.default_workflow_permissions = 'write'; },
    'outside contributors need approval before any workflow runs': s => { s.forkApproval.data.approval_policy = 'first_time_contributors'; },
    'no webhooks': s => { s.hooks.data.push({id: 1}); },
    'no deploy keys': s => { s.keys.data.push({id: 1}); },
    'an active branch ruleset exists': s => { s.rulesets.data = []; },
    'GitHub Pages is not enabled': s => { s.pages = {ok: true, data: {}}; },
  };
  for (const [check, mutate] of Object.entries(weaken)) {
    const snapshot = good();
    mutate(snapshot);
    assert(failing(snapshot).includes(check), check);
  }
  // Unverifiable is failed: a control that cannot be read never counts as present.
  for (const name of Object.keys(good())) {
    const snapshot = good();
    snapshot[name] = {ok: false, status: 403};
    if (name === 'pages') continue; // 404 is the expected, healthy answer
    assert(failing(snapshot).length > 0, 'unreadable ' + name);
  }
  assert(failing({}).length > 15);
});

test('policy messages are shown only for known value-free phrases; anything else becomes a fixed code', () => {
  assert.equal(publicReason(new Error('Financial deployment hold: exact-source owner clearance and final fix evidence required.')), 'Financial deployment hold');
  assert.equal(publicReason(new Error('Release checksum mismatch: dist/server/chunks/secret-name-1234.js')), 'Release checksum mismatch');
  assert.equal(publicReason(new SyntaxError('Unexpected token } in JSON at position 5 near {"accountId":"x"}')), 'input.invalid_json');
  const unknown = publicReason(new TypeError("Cannot read properties of undefined (reading 'accountId' of 0123456789abcdef0123456789abcdef)"));
  assert.equal(unknown, 'policy.error.TypeError');
  assert(!unknown.includes('accountId'));
  assert.equal(publicReason(undefined), 'policy.error.Error');
});
