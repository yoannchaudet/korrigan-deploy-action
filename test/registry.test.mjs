import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { openRegistry, refreshToken } from '../src/registry.mjs';

const host = 'example.azurecr.io';
const repo = 'team/app';

test('scope tokens to the repository and promote an index without rewriting it', async t => {
  const body = '{ "schemaVersion": 2, "manifests": [] }\n';
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const type = 'application/vnd.oci.image.index.v1+json';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.hostname, host);
    assert.equal(options.redirect, 'error');
    if (url.pathname === '/oauth2/exchange') {
      assert.equal(options.body.get('access_token'), 'entra');
      return Response.json({ refresh_token: 'refresh' });
    }
    if (url.pathname === '/oauth2/token') {
      assert.equal(options.body.get('refresh_token'), 'refresh');
      assert.equal(options.body.get('scope'), `repository:${repo}:pull,push,metadata_read`);
      return Response.json({ access_token: 'access' });
    }
    assert.equal(options.headers.authorization, 'Bearer access');
    if (options.method === 'PUT') {
      assert.equal(url.pathname, `/v2/${repo}/manifests/current`);
      assert.equal(options.headers['content-type'], type);
      assert.equal(options.body.toString(), body);
    }
    return new Response(body, { headers: { 'content-type': type, 'docker-content-digest': digest } });
  });
  const token = await refreshToken(host, 'tenant', 'entra');
  const registry = await openRegistry(host, repo, token, false);
  await registry.tag('current', await registry.read(digest));
  await assert.rejects(registry.read(`sha256:${'0'.repeat(64)}`), /mismatch/);
});

test('follow ACR pages only inside the configured repository', async t => {
  let link = `</acr/v1/${repo}/_manifests?last=a>; rel="next"`;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.hostname, host);
    if (url.pathname === '/oauth2/token') {
      assert.match(options.body.get('scope'), /,delete$/);
      return Response.json({ access_token: 'access' });
    }
    const last = url.searchParams.get('last');
    return Response.json({ imageName: repo, manifests: [last ? 'b' : 'a'] }, { headers: last ? {} : { link } });
  });
  const registry = await openRegistry(host, repo, 'refresh', true);
  assert.deepEqual(await registry.list(), ['a', 'b']);
  link = '<https://example.invalid/other>; rel="next"';
  await assert.rejects(registry.list(), /pagination/);
});
