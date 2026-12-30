# Korrigan deploy

Publish a local Docker image to Azure Container Registry (ACR) and deploy it by
digest to an existing Azure Container App or Azure Container Apps Job. Your
workflow builds and tests the image. This composite action handles Azure sign-in,
publication, deployment confirmation, rollback tags, and optional image cleanup.

## Deploy an image

Use a trusted Ubuntu runner with Docker and Azure CLI. The image must be in the
runner's local Docker image store. For Buildx, use `--load` instead of `--push`.
The example builds the image in a separate step. Insert your image tests before
the deployment step.

```yaml
name: Deploy

on:
  push:
    branches: [main]

permissions: {}

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    concurrency:
      group: example-app-production
      cancel-in-progress: false
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: docker buildx build --platform linux/amd64 --load -t app:local .
      - uses: yoannchaudet/korrigan-deploy-action@e33e59d97f878fbcf4bc6dfe2ab86031a17d3470
        id: deploy
        with:
          client-id: ${{ vars.AZURE_CLIENT_ID }}
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}
          image: app:local
          registry: ${{ vars.ACR_LOGIN_SERVER }}
          repository: example-app
          resource-group: rg-example
          container-app: ca-example
          keep-images: '5'
          cleanup-dry-run: 'true'
```

The example **deploys the image**. Only deletion runs in preview mode. Review
the proposed deletions in the log before you set `cleanup-dry-run` to `false`.
Omit both cleanup inputs to disable cleanup.

Use a dedicated ACR repository for each app or job and environment. Only one workflow
at a time can write to it. Use the same concurrency group for every deployment.
GitHub concurrency groups don't coordinate separate GitHub repositories.
Don't run other publishers or retention jobs against this ACR repository.

### Update a job template

Set exactly one of `container-app` or `container-app-job`. To deploy a tested
local image named `publisher:local`, pin the action to a commit that supports
jobs and use the following inputs instead of the app inputs:

```yaml
with:
  client-id: ${{ vars.AZURE_CLIENT_ID }}
  tenant-id: ${{ vars.AZURE_TENANT_ID }}
  subscription-id: ${{ vars.JOB_SUBSCRIPTION_ID }}
  image: publisher:local
  registry: ${{ vars.ACR_LOGIN_SERVER }}
  repository: publisher
  resource-group: rg-publisher
  container-app-job: job-publish
  container-name: publisher
```

The action changes only the selected container's image. It preserves the
command, arguments, environment, resources, sidecars, init containers, volumes,
identity, and trigger settings. It doesn't start an execution or wait for one
to finish. Existing triggers continue to control when the job runs.

## Configure access

Use a Microsoft Entra identity with a GitHub OpenID Connect (OIDC) federated
credential for the calling repository and protected environment. You can
register the workflow identity in Korrigan. Grant the Azure roles separately.
The action uses `azure/login` directly. It doesn't call the Korrigan service,
load vault secrets, or require a client secret.

Use the app or job's subscription ID and the registry's login server, such as
`example.azurecr.io`. The registry can be in a different subscription in
the same Microsoft Entra tenant. The action uses the ACR data plane without
registry discovery or a subscription switch.

| Identity | Scope | Required permissions |
| --- | --- | --- |
| Workflow | Container App | `Microsoft.App/containerApps/read` and `Microsoft.App/containerApps/write` |
| Workflow with cleanup, including preview | Container App | Also `Microsoft.App/containerApps/revisions/read` |
| Workflow | Container Apps Job | `Microsoft.App/jobs/read` and `Microsoft.App/jobs/write` |
| Workflow with cleanup, including preview | Container Apps Job | Also `Microsoft.App/jobs/executions/read` |
| Workflow without deletion | ACR repository | `Container Registry Repository Writer` |
| Workflow with deletion | ACR repository | `Container Registry Repository Contributor` instead of Writer |
| App or job managed identity | ACR repository | `Container Registry Repository Reader` |

Use [ACR repository permissions](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-rbac-abac-repository-permissions)
with a condition for the exact repository name. Configure the app or job to pull
from the registry with its managed identity before deploying. Container Apps
must use single revision mode. For an app or job with multiple containers,
set `container-name` to the container to update. You can't select an init container.

Restrict the deployment environment to trusted branches. Every step in a job
with `id-token: write` can request a token, including build and test steps.
Keep untrusted pull request code in a separate job without that permission.
If this action repository is private, enable
[private action sharing](https://docs.github.com/actions/how-tos/reuse-automations/share-with-your-account)
before calling it from another private repository. Public repositories can't
use a private action directly.

## Deployment and rollback

Docker pushes the local image under the reserved `candidate` tag. The action
checks the pushed digest against ACR and updates the selected container with
`REGISTRY/REPOSITORY@sha256:DIGEST`. It waits up to 5 minutes for Azure to
confirm the deployment. For an app, the latest revision must be ready and
use the requested image. For a job, Azure must report `Succeeded` for
provisioning and return the requested image in the job template. This confirms
the configuration, not whether the job can run successfully.

After confirmation, `previous` points to the prior successful digest in this
repository, and `current` points to the new digest. Deploying the same digest
again preserves `previous`. On the first deployment, the app or job might not have
a rollback image in this repository.

A failed rollout leaves both release tags unchanged and skips cleanup.
An interrupted tag update can leave the app or job ahead of the tags. Retry the
same image to finish promotion. To roll back, pull `previous` and pass the
local image to the action. Don't configure the app or job to pull a mutable tag.

## Image retention

`keep-images` accepts integers of 2 or more. The count includes the distinct
`current` and `previous` images. For example, `5` keeps both releases and the
3 newest eligible untagged images by creation time. Failed pushes that reached
ACR can also leave untagged images. This is a retention target, not a hard cap.

Cleanup removes the `candidate` tag after promotion. Without deletion, the
next push reuses it. Cleanup never removes other tags, locked images, or
manifests referenced by image indexes. It protects images in active app
revisions or in the job template and running or processing executions,
including sidecars and init containers. It rechecks these references and
tags before each deletion. Inactive revisions and completed executions can
lose their images. Add a tag to pin an image you need longer.

If the action can't verify which images are in use or cleanup fails, it stops
cleanup and reports a warning. Deployment and tag promotion failures fail the
workflow step.

## Outputs and tests

Use `steps.deploy.outputs.image` for the deployed reference. The other outputs
are `digest`, `previous-digest` (empty if unavailable), `revision`, and
`deleted-images`. For jobs, `revision` is empty. The workflow summary records
the deployed image and the ready app revision or job name.

Run `node --test` with Node.js 24 or later. Tests use synthetic Azure responses.
CI also pushes a local image to a disposable registry and checks its digest.

## Publish a release

Open [Test and release](https://github.com/yoannchaudet/korrigan-deploy-action/actions/workflows/release.yml)
and select **Run workflow**. Choose `main` and enter an unused version such
as `v1.0.0`. Pushes and pull requests only run tests.

The workflow tests the selected commit, publishes an immutable release, and
verifies the release attestation against the tested commit. Copy the pinned
`uses:` line from the release notes or the verified job summary.

If verification fails after publication, check the existing release before
retrying. Don't reuse a published version. Publish fixes under a new version.
