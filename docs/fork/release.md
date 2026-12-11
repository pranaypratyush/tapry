# Fork release

Fork updates on `podcast` run the inherited CPU CI and Docker build checks. Public pull requests use `ubuntu-24.04`; no GPU runner or secret is required.

Create a tag `fork-vX.Y.Z` only after the integration candidate has passed validation and its `package.json` version is `X.Y.Z`. The workflow accepts only tags whose tagged commit is reachable from `origin/podcast` and whose version matches. It publishes web, Caddy and NVIDIA worker images under `fork-X.Y.Z`; the NVIDIA worker uses the existing `node:22-trixie-slim` runtime build argument. Each build's immutable manifest digest appears in the GitHub Actions run summary. The inherited `v*.*.*` workflow remains reserved for upstream releases.

## Install by digest

After `./setup.sh` has written `deploy/compose/.env`, set `TAPRY_IMAGES=ghcr.io/pranaypratyush` and `TAPRY_VERSION=fork-X.Y.Z` there, then use the digests from the release run summary in the following override. Replace each placeholder with its complete `sha256:...` value:

```yaml
services:
  web:
    image: ghcr.io/pranaypratyush/tapry-web@sha256:WEB_DIGEST
  caddy:
    image: ghcr.io/pranaypratyush/tapry-caddy@sha256:CADDY_DIGEST
  worker:
    image: ghcr.io/pranaypratyush/tapry-web@sha256:WEB_DIGEST
    # For GPU instead, use tapry-nvidia-worker@sha256:WORKER_DIGEST
```

Because Compose merges mappings by service name, use exactly one `worker` entry: choose the web image for CPU or NVIDIA worker image for GPU. Save as `deploy/compose/digest-images.yml`, then run `docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/digest-images.yml pull && docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/digest-images.yml up -d --no-build`. For GPU, also include `-f deploy/compose/docker-compose.nvidia.yml` before the digest override. The digest override replaces mutable image tags while retaining the configured services and NVIDIA device reservation.

## Mirror update rehearsal

Keep `main` a fast-forward mirror of `upstream/main`. For each sync, fetch upstream and fast-forward `main`, then create an integration candidate from `podcast` and merge the refreshed `main` into that candidate. Validate the composed result on the candidate before proposing its merge to `podcast` through the normal protected-branch review flow. Never merge fork work into mirror `main` or bypass branch protection.

A local ancestry rehearsal can use a disposable synthetic upstream commit: create a temporary commit atop the mirror, fast-forward a temporary mirror ref to it, then merge that ref into a temporary candidate based on `podcast`. Confirm the candidate includes the exact `podcast` base and synthetic mirror update, then discard the temporary refs. No remote refs are changed.
