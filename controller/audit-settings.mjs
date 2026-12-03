// GET-only audit of this repository's settings against the controls the design relies on.
// A control that cannot be read counts as failed: an unverifiable control is not a control.
// Usage: AUDIT_TOKEN=<read token> node controller/audit-settings.mjs   (prints names and pass/fail only)
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {CONTROLLER_REPO, ENVIRONMENT, ENVIRONMENT_SECRETS, OWNER, OWNER_ID, SOURCE_BRANCH} from './policy.mjs';

const ENDPOINTS = {
  repo: '', environment: '/environments/' + ENVIRONMENT, branchPolicies: '/environments/' + ENVIRONMENT + '/deployment-branch-policies?per_page=100',
  environmentSecrets: '/environments/' + ENVIRONMENT + '/secrets?per_page=100', repoSecrets: '/actions/secrets?per_page=100', collaborators: '/collaborators?per_page=100',
  actions: '/actions/permissions', workflowPermissions: '/actions/permissions/workflow', forkApproval: '/actions/permissions/fork-pr-contributor-approval',
  hooks: '/hooks', keys: '/keys', rulesets: '/rulesets?includes_parents=false', pages: '/pages',
};
export async function collectSnapshot(token, fetchImpl = fetch) {
  const snapshot = {};
  for (const [name, endpoint] of Object.entries(ENDPOINTS)) {
    try {
      const response = await fetchImpl('https://api.github.com/repos/' + CONTROLLER_REPO + endpoint, {headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json'}, signal: AbortSignal.timeout(15000)});
      snapshot[name] = response.ok ? {ok: true, data: await response.json()} : {ok: false, status: response.status};
    } catch { snapshot[name] = {ok: false, status: 0}; }
  }
  return snapshot;
}
export function evaluateSettings(snapshot) {
  const checks = [], add = (check, ok) => checks.push({check, ok: ok === true});
  const read = name => (snapshot[name]?.ok ? snapshot[name].data : undefined);
  const repo = read('repo'), env = read('environment'), policies = read('branchPolicies')?.branch_policies;
  add('repository identity and public visibility', repo?.full_name === CONTROLLER_REPO && repo.private === false && repo.fork === false);
  add('default branch is ' + SOURCE_BRANCH, repo?.default_branch === SOURCE_BRANCH);
  add('issues, wiki and discussions disabled', repo && repo.has_issues === false && repo.has_wiki === false && repo.has_discussions !== true);
  const rule = env?.protection_rules?.find(r => r.type === 'required_reviewers');
  add('environment has exactly the owner as reviewer', rule?.reviewers?.length === 1 && rule.reviewers[0].type === 'User' && rule.reviewers[0].reviewer?.login === OWNER && rule.reviewers[0].reviewer?.id === OWNER_ID);
  add('environment admin bypass disabled', env?.can_admins_bypass === false);
  add('environment allows only the controller branch', env?.deployment_branch_policy?.custom_branch_policies === true && env.deployment_branch_policy.protected_branches === false && policies?.length === 1 && policies[0].name === SOURCE_BRANCH && policies[0].type === 'branch');
  const names = read('environmentSecrets')?.secrets?.map(s => s.name);
  add('environment secrets are all expected names', Array.isArray(names) && names.every(n => ENVIRONMENT_SECRETS.includes(n)));
  add('environment holds the source read token', Array.isArray(names) && names.includes('SOURCE_READ_TOKEN'));
  add('no repository-level secrets', read('repoSecrets')?.total_count === 0);
  add('owner is the only collaborator', Array.isArray(read('collaborators')) && read('collaborators').length === 1 && read('collaborators')[0].login === OWNER);
  add('only selected actions are allowed', read('actions')?.enabled === true && read('actions').allowed_actions === 'selected');
  add('default workflow token is read-only and cannot approve pull requests', read('workflowPermissions')?.default_workflow_permissions === 'read' && read('workflowPermissions').can_approve_pull_request_reviews === false);
  add('outside contributors need approval before any workflow runs', read('forkApproval')?.approval_policy === 'all_external_contributors');
  add('no webhooks', Array.isArray(read('hooks')) && read('hooks').length === 0);
  add('no deploy keys', Array.isArray(read('keys')) && read('keys').length === 0);
  const rulesets = read('rulesets');
  const protects = Array.isArray(rulesets) && rulesets.some(r => r.enforcement === 'active' && r.target === 'branch');
  add('an active branch ruleset exists', protects);
  add('GitHub Pages is not enabled', snapshot.pages?.ok === false && snapshot.pages.status === 404);
  return checks;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!process.env.AUDIT_TOKEN) throw new Error('Set AUDIT_TOKEN to a read-capable token. It is never printed.');
  const checks = evaluateSettings(await collectSnapshot(process.env.AUDIT_TOKEN));
  for (const c of checks) console.log((c.ok ? 'PASS ' : 'FAIL ') + c.check);
  process.exitCode = checks.every(c => c.ok) ? 0 : 1;
}
