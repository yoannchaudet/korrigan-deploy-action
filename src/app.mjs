import { setTimeout as sleep } from 'node:timers/promises';
import { digestOf } from './registry.mjs';

const arm = 'https://management.azure.com';
const version = 'api-version=2025-01-01';

export function containerApp({ subscription, group, app, container }, token) {
  const path = `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.App/containerApps/${app}`;
  const endpoint = `${arm}${path}?${version}`;

  async function request(url, patch) {
    const response = await fetch(url, {
      method: patch ? 'PATCH' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(patch), redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Azure Container Apps returned HTTP ${response.status} for ${app}.`);
    if (!patch) return response.json();
  }

  function target(properties) {
    if (properties.configuration?.activeRevisionsMode !== 'Single') {
      throw new Error('The Container App must use single revision mode.');
    }
    const containers = properties.template.containers;
    const selected = container ? containers.find(c => c.name === container) : containers.length === 1 && containers[0];
    if (!selected?.image) throw new Error('Specify a valid container-name for this app.');
    return selected;
  }

  return {
    async snapshot() {
      const { location, properties } = await request(endpoint);
      const selected = target(properties);
      return { location, properties, selected, image: selected.image };
    },
    async deploy({ location, properties, selected }, image) {
      const changed = selected.image !== image;
      if (changed) {
        // A merge patch replaces the containers array, including any sidecars.
        const containers = properties.template.containers.map(c => c === selected ? { ...c, image } : c);
        await request(endpoint, { location, properties: { template: { containers } } });
      }
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        const { properties: state } = await request(endpoint);
        const revision = state.latestRevisionName;
        if (['Failed', 'Canceled'].includes(state.provisioningState)) {
          throw new Error(`Container App update ${state.provisioningState}.`);
        }
        if (state.provisioningState === 'Succeeded' && revision && revision === state.latestReadyRevisionName
          && (!changed || revision !== properties.latestRevisionName) && target(state).image === image) {
          return revision;
        }
        await sleep(5000);
      }
      throw new Error('Timed out waiting for the deployed revision to become ready.');
    },
    async activeDigests(prefix, revision, image) {
      let url = new URL(`${arm}${path}/revisions?${version}`);
      const seen = new Set();
      const active = new Set();
      let found = false;
      while (url) {
        if (url.origin !== arm || url.pathname.toLowerCase() !== `${path}/revisions`.toLowerCase() || seen.has(url.href)) {
          throw new Error('Unexpected Azure revision pagination link.');
        }
        seen.add(url.href);
        const page = await request(url);
        for (const { name, properties } of page.value) {
          if (properties.active === false) continue;
          const containers = properties.template.containers;
          const initContainers = properties.template.initContainers ?? [];
          if (properties.active !== true || !Array.isArray(containers) || !containers.length || !Array.isArray(initContainers)) {
            throw new Error('Incomplete active revision data.');
          }
          if (name === revision && containers.some(c => c.image === image)) found = true;
          for (const c of [...containers, ...initContainers]) {
            if (c.image.startsWith(`${prefix}@`)) active.add(digestOf(c.image.slice(prefix.length + 1)));
            else if (c.image === prefix || c.image.startsWith(`${prefix}:`)) {
              throw new Error('An active revision uses a mutable tag in this repository.');
            }
          }
        }
        url = page.nextLink ? new URL(page.nextLink, url) : null;
      }
      if (!found) throw new Error('The deployed revision is no longer confirmed active.');
      return active;
    },
  };
}
