import { digestOf } from './registry.mjs';

function untagged(manifest) {
  if (manifest.tags != null && !Array.isArray(manifest.tags)) throw new Error('Invalid ACR tags.');
  return !manifest.tags?.length && manifest.changeableAttributes?.deleteEnabled === true;
}

export async function candidates(registry, promoted, active, keep) {
  const manifests = await registry.list();
  const children = new Set();
  const seen = new Set();
  const images = [];
  for (const m of manifests) {
    const digest = digestOf(m.digest);
    if (seen.has(digest) || !Number.isFinite(Date.parse(m.createdTime))) {
      throw new Error('Invalid or duplicate ACR manifest metadata.');
    }
    seen.add(digest);
    for (const ref of m.references ?? []) children.add(digestOf(ref.digest));
    const eligible = !promoted.has(digest) && untagged(m);
    if (!eligible && (m.configMediaType || m.references?.length)) continue;
    // Some registries omit index references from the metadata response.
    const manifest = JSON.parse((await registry.read(digest)).body);
    for (const ref of manifest.manifests ?? []) children.add(digestOf(ref.digest));
    if (!eligible || manifest.subject || manifest.artifactType) continue;
    const configType = manifest.config?.mediaType;
    if (manifest.manifests?.length || configType === 'application/vnd.oci.image.config.v1+json'
      || configType === 'application/vnd.docker.container.image.v1+json') images.push(m);
  }
  for (const digest of [...promoted, ...active]) {
    if (!seen.has(digest)) throw new Error('ACR inventory is missing a deployed image.');
  }
  // An index and its platform and attestation manifests count as one image.
  return images
    .filter(m => !children.has(m.digest))
    .sort((a, b) => Date.parse(b.createdTime) - Date.parse(a.createdTime))
    .slice(Math.max(0, keep - promoted.size))
    .filter(m => !active.has(m.digest))
    .map(m => m.digest);
}

export async function cleanup(registry, activeDigests, digest, previous, keep, dryRun) {
  let deleted = 0;
  try {
    const promoted = new Set([digest]);
    if (previous) promoted.add(previous);
    const active = await activeDigests();
    const targets = await candidates(registry, promoted, active, keep);
    if ((await registry.read('candidate')).digest !== digest) throw new Error('The candidate tag changed.');
    if (dryRun) console.log('Would remove the candidate tag.');
    else await registry.untagCandidate();

    for (const target of targets) {
      if ((await activeDigests()).has(target)) continue;
      const latest = await registry.inspect(target);
      if (latest.digest !== target || !untagged(latest)) continue;
      if (dryRun) console.log(`Would delete ${target}.`);
      else {
        await registry.remove(target);
        deleted++;
        console.log(`Deleted ${target}.`);
      }
    }
  } catch (error) {
    console.warn(`::warning::Deployment succeeded but cleanup stopped: ${error.message.replace(/[\r\n]/g, ' ')}`);
  }
  return deleted;
}
