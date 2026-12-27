import { createHash } from 'node:crypto';

const accept = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];

export function digestOf(value) {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new Error('Expected a SHA-256 image digest.');
  }
  return value;
}

async function request(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok && !(options.optional && response.status === 404)) {
    throw new Error(`ACR ${options.method ?? 'GET'} ${url.pathname} returned HTTP ${response.status}.`);
  }
  return response;
}

async function exchange(registry, operation, fields, key) {
  const response = await request(new URL(`https://${registry}/oauth2/${operation}`), {
    method: 'POST', body: new URLSearchParams({ service: registry, ...fields }),
  });
  const token = (await response.json())[key];
  if (typeof token !== 'string' || !token) throw new Error(`ACR did not return ${key}.`);
  return token;
}

export function refreshToken(registry, tenant, accessToken) {
  return exchange(registry, 'exchange', {
    grant_type: 'access_token', tenant, access_token: accessToken,
  }, 'refresh_token');
}

export function openRegistry(registry, repository, refresh, canDelete) {
  const scope = `repository:${repository}:pull,push,metadata_read${canDelete ? ',delete' : ''}`;
  const base = `https://${registry}`;
  const manifests = `/v2/${repository}/manifests`;
  const metadata = `/acr/v1/${repository}`;
  let token;
  let renewAt = 0;
  async function api(path, options = {}) {
    // The rollout can outlast an ACR access token.
    if (Date.now() >= renewAt) {
      token = await exchange(registry, 'token', {
        grant_type: 'refresh_token', refresh_token: refresh, scope,
      }, 'access_token');
      renewAt = Date.now() + 240_000;
    }
    return request(new URL(path, base), {
      ...options, headers: { ...options.headers, authorization: `Bearer ${token}` },
    });
  }

  async function read(ref, optional = false) {
    const response = await api(`${manifests}/${ref}`, { headers: { accept: accept.join(', ') }, optional });
    if (response.status === 404) return null;
    const type = response.headers.get('content-type')?.split(';')[0];
    if (!accept.includes(type)) throw new Error(`Unsupported manifest type for ${ref}.`);
    const body = Buffer.from(await response.arrayBuffer());
    const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    if (digest !== response.headers.get('docker-content-digest') || (ref.startsWith('sha256:') && ref !== digest)) {
      throw new Error(`ACR manifest digest mismatch for ${ref}.`);
    }
    return { body, type, digest };
  }

  async function tag(name, manifest) {
    // Sending the exact original bytes preserves the digest, including for OCI indexes.
    const response = await api(`${manifests}/${name}`, {
      method: 'PUT', headers: { 'content-type': manifest.type }, body: manifest.body,
    });
    if (response.headers.get('docker-content-digest') !== manifest.digest) {
      throw new Error(`ACR did not confirm the ${name} digest.`);
    }
  }

  return {
    read, tag,
    async list() {
      const path = `${metadata}/_manifests`;
      let url = new URL(`${path}?n=100`, base);
      const results = [];
      const seen = new Set();
      while (url) {
        if (url.origin !== base || url.pathname !== path || seen.has(url.href)) {
          throw new Error('Unexpected ACR pagination link.');
        }
        seen.add(url.href);
        const response = await api(url);
        const page = await response.json();
        if (page.imageName !== repository || !Array.isArray(page.manifests)) {
          throw new Error('Invalid ACR manifest list.');
        }
        results.push(...page.manifests);
        const link = response.headers.get('link');
        if (!link) break;
        const next = link.match(/^<([^>]+)>;\s*rel="?next"?$/i);
        if (!next) throw new Error('Invalid ACR pagination link.');
        url = new URL(next[1], url);
      }
      return results;
    },
    async inspect(digest) {
      const response = await api(`${metadata}/_manifests/${digestOf(digest)}`);
      return (await response.json()).manifest;
    },
    untagCandidate: () => api(`${metadata}/_tags/candidate`, { method: 'DELETE' }),
    remove: digest => api(`${manifests}/${digestOf(digest)}`, { method: 'DELETE' }),
  };
}
