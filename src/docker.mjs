import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function push(image, registry, repository, refreshToken) {
  const target = `${registry}/${repository}:candidate`;
  const config = mkdtempSync(join(tmpdir(), 'korrigan-docker-'));
  try {
    // Keep the runner's normal Docker credentials and credential helpers untouched.
    const auth = Buffer.from(`00000000-0000-0000-0000-000000000000:${refreshToken}`).toString('base64');
    writeFileSync(join(config, 'config.json'), JSON.stringify({ auths: { [registry]: { auth } } }), { mode: 0o600 });
    const docker = (...args) => execFileSync('docker', ['--config', config, ...args], {
      encoding: 'utf8', timeout: 600_000, stdio: ['ignore', 'pipe', 'inherit'],
    });
    docker('image', 'tag', '--', image, target);
    const output = docker('image', 'push', target);
    const digest = output.match(/digest: (sha256:[0-9a-f]{64})\b/)?.[1];
    if (!digest) throw new Error('Docker did not report a pushed image digest.');
    return digest;
  } finally {
    rmSync(config, { recursive: true });
  }
}
