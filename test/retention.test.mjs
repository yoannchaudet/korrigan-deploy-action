import assert from 'node:assert/strict';
import test from 'node:test';
import { containerApp } from '../src/app.mjs';
import { candidates, cleanup } from '../src/retention.mjs';

const digest = n => `sha256:${String(n).padStart(64, '0')}`;
function manifest(n, tags = []) {
  return {
    digest: digest(n), tags, createdTime: `2026-01-0${n}T12:00:00Z`,
    changeableAttributes: { deleteEnabled: true },
  };
}

const current = manifest(5, ['current', 'candidate']);
const previous = manifest(4, ['previous']);
const promoted = new Set([current.digest, previous.digest]);
const images = [manifest(1), manifest(3), current, manifest(2), previous];

test('count the two releases and newest images, not tags, attestations or index children', async t => {
  const registry = fixture(t);
  registry.list = async () => [...images, manifest(6), manifest(7), manifest(8, ['pinned']), manifest(9)];
  const read = registry.read;
  registry.read = async ref => {
    if (ref === current.digest) return { body: JSON.stringify({ manifests: [{ digest: digest(6) }, { digest: digest(7) }] }) };
    if (ref === digest(9)) return { body: JSON.stringify({ subject: { digest: digest(3) } }) };
    return read(ref);
  };
  assert.deepEqual(await candidates(registry, promoted, new Set(), 3), [digest(2), digest(1)]);
  assert.deepEqual(await candidates(registry, promoted, new Set([digest(2)]), 2), [digest(3), digest(1)]);
  assert.deepEqual(await candidates(registry, promoted, new Set(), 5), []);
  await assert.rejects(candidates(registry, promoted, new Set([digest(0)]), 2), /missing/);
});

function fixture(t) {
  return {
    list: async () => images,
    read: async ref => ref === 'candidate' ? current : {
      body: JSON.stringify({ config: { mediaType: 'application/vnd.oci.image.config.v1+json' } }),
    },
    inspect: async ref => images.find(m => m.digest === ref),
    untagCandidate: t.mock.fn(), remove: t.mock.fn(),
  };
}

test('cleanup proceeds when Azure returns null for initContainers', async t => {
  const registry = fixture(t);
  const app = containerApp({ subscription: 'sub', group: 'rg', app: 'app' }, 'arm');
  const prefix = 'example.azurecr.io/team/app';
  const image = `${prefix}@${current.digest}`;
  const template = { containers: [{ image }], initContainers: null };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    value: [{ name: 'r2', properties: { active: true, template } }],
  }));
  const active = () => app.activeDigests(prefix, 'r2', image);
  assert.equal(await cleanup(registry, active, current.digest, previous.digest, 4, false), 1);
  assert.deepEqual(registry.remove.mock.calls.map(c => c.arguments), [[digest(1)]]);
  assert.equal(registry.untagCandidate.mock.callCount(), 1);
});

test('recheck active revisions and tags before each deletion', async t => {
  const registry = fixture(t);
  let calls = 0;
  const active = async () => new Set(++calls === 1 ? [] : [digest(1)]);
  registry.inspect = async ref => ref === digest(2) ? manifest(2, ['saved']) : manifest(3);
  assert.equal(await cleanup(registry, active, current.digest, previous.digest, 2, false), 1);
  assert.deepEqual(registry.remove.mock.calls.map(c => c.arguments), [[digest(3)]]);
  assert.equal(registry.untagCandidate.mock.callCount(), 1);
});

test('dry run lists candidates without deleting even the staging tag', async t => {
  const registry = fixture(t);
  const log = t.mock.method(console, 'log', () => {});
  assert.equal(await cleanup(registry, async () => new Set(), current.digest, previous.digest, 3, true), 0);
  assert.deepEqual(log.mock.calls.map(c => c.arguments[0]), [
    'Would remove the candidate tag.', `Would delete ${digest(2)}.`, `Would delete ${digest(1)}.`,
  ]);
  assert.equal(registry.remove.mock.callCount(), 0);
  assert.equal(registry.untagCandidate.mock.callCount(), 0);
});

test('uncertain revision state warns without attempting deletion', async t => {
  const registry = fixture(t);
  const warning = t.mock.method(console, 'warn', () => {});
  const active = async () => { throw new Error('missing revision permission'); };
  assert.equal(await cleanup(registry, active, current.digest, previous.digest, 2, false), 0);
  assert.match(warning.mock.calls[0].arguments[0], /::warning::.*missing revision permission/);
  assert.equal(registry.remove.mock.callCount(), 0);
  assert.equal(registry.untagCandidate.mock.callCount(), 0);
});
