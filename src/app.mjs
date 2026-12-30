import timers from 'node:timers/promises';
import { digestOf } from './registry.mjs';

const arm = 'https://management.azure.com';
const version = 'api-version=2025-01-01';

function revisionReady(properties) {
  return Boolean(properties.latestRevisionName) && properties.latestRevisionName === properties.latestReadyRevisionName;
}

function collectDigests(active, prefix, template, source) {
  const containers = template?.containers;
  const initContainers = template?.initContainers ?? [];
  if (!Array.isArray(containers) || !containers.length || !Array.isArray(initContainers)) {
    throw new Error(`Incomplete ${source} data.`);
  }
  for (const c of [...containers, ...initContainers]) {
    if (typeof c?.image !== 'string' || !c.image) throw new Error(`Incomplete ${source} data.`);
    if (c.image.startsWith(`${prefix}@`)) active.add(digestOf(c.image.slice(prefix.length + 1)));
    else if (c.image === prefix || c.image.startsWith(`${prefix}:`)) {
      throw new Error(`The ${source} uses a mutable tag in this repository.`);
    }
  }
}

export function containerApp({ subscription, group, app, job, container }, token) {
  const resource = job ? `jobs/${job}` : `containerApps/${app}`;
  const path = `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.App/${resource}`;
  const endpoint = `${arm}${path}?${version}`;

  async function request(url, patch) {
    const response = await fetch(url, {
      method: patch ? 'PATCH' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(patch), redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Azure Container Apps returned HTTP ${response.status} for ${job || app}.`);
    if (!patch) return response.json();
  }

  async function* list(collection) {
    const listPath = `${path}/${collection}`;
    let url = new URL(`${arm}${listPath}?${version}`);
    const seen = new Set();
    while (url) {
      if (url.origin !== arm || url.pathname.toLowerCase() !== listPath.toLowerCase() || seen.has(url.href)) {
        throw new Error(`Unexpected Azure ${collection} pagination link.`);
      }
      seen.add(url.href);
      const page = await request(url);
      if (!Array.isArray(page.value)) throw new Error(`Incomplete Azure ${collection} data.`);
      yield* page.value;
      url = page.nextLink ? new URL(page.nextLink, url) : null;
    }
  }

  function target(properties) {
    if (!job && properties.configuration?.activeRevisionsMode !== 'Single') {
      throw new Error('The Container App must use single revision mode.');
    }
    const containers = properties.template?.containers;
    if (!Array.isArray(containers)) throw new Error('Missing container template.');
    const matches = container ? containers.filter(c => c.name === container) : containers;
    if (matches.length !== 1 || !matches[0]?.image) throw new Error('Specify a valid container-name.');
    return matches[0];
  }

  return {
    async snapshot() {
      const { location, properties } = await request(endpoint);
      const selected = target(properties);
      const ready = job ? properties.provisioningState === 'Succeeded' : revisionReady(properties);
      return { location, properties, selected, image: selected.image, ready };
    },
    async deploy({ location, properties, selected }, image) {
      const changed = selected.image !== image;
      if (changed) {
        // A merge patch replaces the containers array, including any sidecars.
        const containers = properties.template.containers.map(c => c === selected ? { ...c, image } : c);
        const patch = { properties: { template: { containers } } };
        await request(endpoint, job ? patch : { location, ...patch });
      }
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        const { properties: state } = await request(endpoint);
        const status = state.provisioningState;
        if (['Failed', 'Canceled'].includes(status) || (job && status === 'Deleting')) {
          throw new Error(`${job ? 'Container Apps Job' : 'Container App'} update ${status}.`);
        }
        if (status === 'Succeeded' && (job || revisionReady(state))
          && (job || !changed || state.latestRevisionName !== properties.latestRevisionName)
          && target(state).image === image) {
          return job ? '' : state.latestRevisionName;
        }
        await timers.setTimeout(5000);
      }
      if (job) throw new Error('Timed out waiting for the job template update.');
      throw new Error('Timed out waiting for the deployed revision to become ready.');
    },
    async activeDigests(prefix, revision, image) {
      const active = new Set();
      if (job) {
        const { properties } = await request(endpoint);
        if (properties.provisioningState !== 'Succeeded' || target(properties).image !== image) {
          throw new Error('The deployed job template is no longer confirmed.');
        }
        collectDigests(active, prefix, properties.template, 'job template');
        for await (const { properties: execution } of list('executions')) {
          if (['Succeeded', 'Failed', 'Stopped'].includes(execution.status)) continue;
          if (!['Running', 'Processing'].includes(execution.status)) throw new Error('Uncertain job execution status.');
          collectDigests(active, prefix, execution.template, 'job execution');
        }
        return active;
      }
      let found = false;
      for await (const { name, properties } of list('revisions')) {
        if (properties.active === false) continue;
        if (properties.active !== true) throw new Error('Incomplete active revision data.');
        collectDigests(active, prefix, properties.template, 'active revision');
        if (name === revision && properties.template.containers.some(c => c.image === image)) found = true;
      }
      if (!found) throw new Error('The deployed revision is no longer confirmed active.');
      return active;
    },
  };
}
