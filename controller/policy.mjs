// Fixed identities and limits of this controller. Nothing here comes from a workflow
// input or a variable, so a dispatch cannot widen them; changing one is a reviewed commit.
export const OWNER = 'hamdysaleh00';
export const OWNER_ID = 357128652;
export const SOURCE_REPO = 'hamdysaleh00/Tap4Service';
export const SOURCE_REPO_ID = 1460601709;
export const SOURCE_BRANCH = 'integration/tap4service-v1';
export const CONTROLLER_REPO = 'hamdysaleh00/Tap4Service-deploy';
export const CONTROLLER_REF = 'refs/heads/' + SOURCE_BRANCH; // the controller's default branch carries the same name on purpose
export const ENVIRONMENT = 'staging';
export const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
export const PHASES = Object.freeze(['acceptance', 'transport', 'bootstrap', 'enrollment', 'operations']);
export const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
export const ARTIFACT_HOSTS = Object.freeze(['githubusercontent.com', 'blob.core.windows.net']);
// Secrets allowed on the staging environment, and nowhere else.
export const ENVIRONMENT_SECRETS = Object.freeze([
  'SOURCE_READ_TOKEN', 'CLOUDFLARE_API_TOKEN', 'STAGING_WORKER_SECRETS_JSON', 'OPS_HEALTH_TOKEN', 'SMOKE_FIXTURES_JSON',
  'RELEASE_TOPOLOGIES_JSON', 'FIRST_DEPLOYMENT_INVENTORY_JSON', 'MIGRATION_REVIEW_JSON', 'FINANCIAL_RELEASE_REVIEW_JSON',
  'STAGING_SINGLE_MAINTAINER_EXCEPTION_JSON',
]);
