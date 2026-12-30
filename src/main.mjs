import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { containerApp } from './app.mjs';
import { push } from './docker.mjs';
import { digestOf, openRegistry, refreshToken } from './registry.mjs';
import { cleanup } from './retention.mjs';

export function inputs(env) {
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  function required(key, pattern) {
    if (!env[key] || !pattern.test(env[key])) throw new Error(`Missing or invalid ${key}.`);
    return env[key];
  }
  const keep = env.KEEP_IMAGES ? Number(required('KEEP_IMAGES', /^[1-9]\d*$/)) : undefined;
  if (keep !== undefined && (!Number.isSafeInteger(keep) || keep < 2)) {
    throw new Error('keep-images must be an integer of at least 2.');
  }
  const dryRun = required('CLEANUP_DRY_RUN', /^(true|false)$/) === 'true';
  if (dryRun && !keep) throw new Error('cleanup-dry-run requires keep-images.');
  if (Boolean(env.CONTAINER_APP) === Boolean(env.CONTAINER_APP_JOB)) {
    throw new Error('Specify exactly one of container-app or container-app-job.');
  }
  const name = /^[a-z][a-z0-9-]*[a-z0-9]$/;
  return {
    tenant: required('TENANT_ID', uuid),
    subscription: required('SUBSCRIPTION_ID', uuid),
    image: required('LOCAL_IMAGE', /^[a-zA-Z0-9][a-zA-Z0-9./_:@-]*$/),
    registry: required('REGISTRY', /^[a-z0-9]{5,50}(-[a-z0-9]+)?\.azurecr\.io$/),
    repository: required('REPOSITORY', /^[a-z0-9]+(?:(?:[._/]|__|-+)[a-z0-9]+)*$/),
    group: required('RESOURCE_GROUP', /^[\w().-]{1,90}$/),
    app: env.CONTAINER_APP && required('CONTAINER_APP', name),
    job: env.CONTAINER_APP_JOB && required('CONTAINER_APP_JOB', name),
    container: env.CONTAINER_NAME, keep, dryRun,
  };
}

function accessToken(resource) {
  return execFileSync('az', ['account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'],
    { encoding: 'utf8', timeout: 60_000 }).trim();
}

export async function release(config, app, registry, before, digest) {
  const prefix = `${config.registry}/${config.repository}`;
  const image = `${prefix}@${digestOf(digest)}`;
  const candidate = await registry.read('candidate');
  if (candidate.digest !== digest) throw new Error('The candidate tag does not match the Docker push.');
  const current = await registry.read('current', true);
  let previous = current;
  // Recover the last ready digest on first adoption or after interrupted promotion.
  if (before.ready && before.image !== image && before.image.startsWith(`${prefix}@`)) {
    const running = digestOf(before.image.slice(prefix.length + 1));
    if (running !== current?.digest) previous = await registry.read(running);
  }
  const unchanged = previous?.digest === digest;
  if (unchanged) previous = await registry.read('previous', true);

  console.log(`Deploying ${image}.`);
  const revision = await app.deploy(before, image);
  if (previous && !unchanged) await registry.tag('previous', previous);
  if (current?.digest !== digest) await registry.tag('current', candidate);
  const rollback = previous?.digest ?? '';
  const deleted = config.keep ? await cleanup(registry, () => app.activeDigests(prefix, revision, image),
    digest, rollback, config.keep, config.dryRun) : 0;
  return { image, digest, 'previous-digest': rollback, revision, 'deleted-images': deleted };
}

async function main() {
  const config = inputs(process.env);
  const app = containerApp(config, accessToken('https://management.azure.com/'));
  const refresh = await refreshToken(config.registry, config.tenant, accessToken('https://containerregistry.azure.net'));
  console.log(`Publishing ${config.image} to ${config.registry}/${config.repository}.`);
  const digest = push(config.image, config.registry, config.repository, refresh);
  const registry = openRegistry(config.registry, config.repository, refresh, Boolean(config.keep && !config.dryRun));
  const result = await release(config, app, registry, await app.snapshot(), digest);
  for (const [key, value] of Object.entries(result)) {
    if (/[\r\n]/.test(value)) throw new Error(`Invalid output ${key}.`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  const destination = config.job ? `job template \`${config.job}\`` : `\`${result.revision}\``;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `Deployed \`${result.image}\` to ${destination}. Deleted ${result['deleted-images']} images.\n`);
}

if (import.meta.main) await main();
