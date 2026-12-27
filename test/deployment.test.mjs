import assert from 'node:assert/strict';
import test from 'node:test';
import { containerApp } from '../src/app.mjs';
import { inputs, release } from '../src/main.mjs';

const old = `sha256:${'a'.repeat(64)}`;
const next = `sha256:${'b'.repeat(64)}`;
const id = '00000000-0000-0000-0000-000000000001';
const env = {
  REGISTRY: 'example.azurecr.io', REPOSITORY: 'team/app', LOCAL_IMAGE: 'app:test',
  TENANT_ID: id, SUBSCRIPTION_ID: id, RESOURCE_GROUP: 'rg-app', CONTAINER_APP: 'ca-app',
  CONTAINER_NAME: 'web', CLEANUP_DRY_RUN: 'false',
};
const config = inputs(env);
const prefix = `${config.registry}/${config.repository}`;
const image = `${prefix}@${next}`;

test('reject invalid targets and ambiguous retention settings before publishing', () => {
  for (const change of [
    { REGISTRY: 'example.azurecr.io.other.test' }, { REPOSITORY: '../team' }, { LOCAL_IMAGE: '--help' },
    { KEEP_IMAGES: '1' }, { KEEP_IMAGES: '2.5' }, { CLEANUP_DRY_RUN: 'true' }, { CLEANUP_DRY_RUN: 'yes' },
  ]) assert.throws(() => inputs({ ...env, ...change }));
  assert.equal(inputs({ ...env, KEEP_IMAGES: '2' }).keep, 2);
});

function state(ref, revision) {
  return {
    location: 'westus2',
    properties: {
      configuration: { activeRevisionsMode: 'Single' },
      provisioningState: 'Succeeded', latestReadyRevisionName: revision, latestRevisionName: revision,
      template: { containers: [
        { name: 'web', image: ref, env: [{ name: 'CONFIG', secretRef: 'config' }] },
        { name: 'sidecar', image: 'other.azurecr.io/sidecar:1' },
      ] },
    },
  };
}

test('only patch the named image and promote after Azure confirms the new ready revision', async t => {
  const initial = state(`${prefix}@${old}`, 'r1');
  const ready = state(image, 'r2');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, new RegExp(`/subscriptions/${id}/resourceGroups/rg-app/providers/Microsoft.App/containerApps/ca-app\\?`));
    if (options.method === 'PATCH') {
      assert.deepEqual(JSON.parse(options.body), { location: 'westus2', properties: { template: ready.properties.template } });
      calls.push('patch');
      return new Response(null, { status: 202 });
    }
    if (!calls.length) return Response.json(initial);
    calls.push('ready');
    return Response.json(ready);
  });
  const app = containerApp(config, 'arm');
  const registry = {
    read: async ref => ({ digest: ref === 'candidate' ? next : old }),
    tag: async (tag, { digest }) => calls.push([tag, digest]),
  };
  const result = await release(config, app, registry, await app.snapshot(), next);
  assert.deepEqual(calls, ['patch', 'ready', ['previous', old], ['current', next]]);
  assert.deepEqual(result, { image, digest: next, 'previous-digest': old, revision: 'r2', 'deleted-images': 0 });
});

test('do not patch, rotate or lose the rollback digest on a retry', async t => {
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.method, 'GET');
    return Response.json(state(image, 'r2'));
  });
  const app = containerApp(config, 'arm');
  const registry = { read: async ref => ({ digest: ref === 'previous' ? old : next }) };
  const result = await release(config, app, registry, await app.snapshot(), next);
  assert.equal(result['previous-digest'], old);
});

test('a failed rollout never promotes or runs cleanup', async t => {
  const failed = state(image, 'r2');
  failed.properties.provisioningState = 'Failed';
  t.mock.method(globalThis, 'fetch', async () => Response.json(failed));
  const app = containerApp(config, 'arm');
  const registry = { read: async ref => ({ digest: ref === 'candidate' ? next : old }), tag: t.mock.fn(), list: t.mock.fn() };
  await assert.rejects(release({ ...config, keep: 2 }, app, registry, await app.snapshot(), next), /Failed/);
  assert.equal(registry.tag.mock.callCount(), 0);
  assert.equal(registry.list.mock.callCount(), 0);
});

test('a changed candidate or a failed tag write stops before cleanup', async t => {
  const app = { deploy: t.mock.fn(async () => 'r2') };
  const registry = {
    read: async () => ({ digest: old }), list: t.mock.fn(),
    tag: async () => { throw new Error('tag locked'); },
  };
  const before = { image: 'bootstrap', properties: {} };
  await assert.rejects(release(config, app, registry, before, next), /candidate/);
  assert.equal(app.deploy.mock.callCount(), 0);
  registry.read = async ref => ({ digest: ref === 'candidate' ? next : old });
  await assert.rejects(release({ ...config, keep: 2 }, app, registry, before, next), /tag locked/);
  assert.equal(registry.list.mock.callCount(), 0);
});

test('reject malformed container lists on active revisions', async t => {
  const app = containerApp(config, 'arm');
  const template = { containers: [{ image }], initContainers: '' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    value: [{ name: 'r2', properties: { active: true, template } }],
  }));
  await assert.rejects(app.activeDigests(prefix, 'r2', image), /Incomplete active revision data/);
});

test('discover active app and init containers across pages and fail closed on mutable references', async t => {
  const app = containerApp(config, 'arm');
  let init = `${prefix}@${old}`;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.searchParams.has('page')) {
      return Response.json({ value: [{ name: 'r1', properties: {
        active: true, template: { containers: [{ image: 'other:latest' }], initContainers: [{ image: init }] },
      } }] });
    }
    return Response.json({
      value: [{ name: 'r2', properties: { active: true, template: state(image, 'r2').properties.template } }],
      nextLink: '?page=2',
    });
  });
  assert.deepEqual(await app.activeDigests(prefix, 'r2', image), new Set([old, next]));
  init = `${prefix}:latest`;
  await assert.rejects(app.activeDigests(prefix, 'r2', image), /mutable tag/);
});
