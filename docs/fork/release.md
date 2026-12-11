# Fork release

Fork updates on `podcast` run the inherited CPU CI and Docker build checks. Public pull requests use `ubuntu-24.04`; no GPU runner or secret is required.

Create a tag `fork-vX.Y.Z` only after the integration candidate has passed validation and its `package.json` version is `X.Y.Z`. The workflow accepts only tags whose tagged commit is reachable from `origin/podcast` and whose version matches. It publishes web, Caddy and NVIDIA worker images under `fork-X.Y.Z`; the NVIDIA worker uses the existing `node:22-trixie-slim` runtime build argument. Each build's immutable manifest digest appears in the GitHub Actions run summary. The inherited `v*.*.*` workflow remains reserved for upstream releases.

## Install by digest

After `./setup.sh` has written `deploy/compose/.env`, set `TAPRY_IMAGES=ghcr.io/pranaypratyush` and `TAPRY_VERSION=fork-X.Y.Z` there. The digest placeholders below stand for the hexadecimal characters only, without the `sha256:` prefix. Copy the complete digest values from the release run summary.

Save this CPU override as `deploy/compose/digest-images.yml`:

```yaml
services:
  web:
    image: ghcr.io/pranaypratyush/tapry-web@sha256:WEB_DIGEST_HEX
  caddy:
    image: ghcr.io/pranaypratyush/tapry-caddy@sha256:CADDY_DIGEST_HEX
  worker:
    image: ghcr.io/pranaypratyush/tapry-web@sha256:WEB_DIGEST_HEX
```

From `deploy/compose`, pull and start with the same file set and explicit environment file:

```sh
docker compose --env-file .env -f docker-compose.yml -f digest-images.yml pull
docker compose --env-file .env -f docker-compose.yml -f digest-images.yml up -d --no-build
```

For GPU deployment, change the `worker.image` value in the override to `ghcr.io/pranaypratyush/tapry-nvidia-worker@sha256:WORKER_DIGEST_HEX`. Add `-f docker-compose.nvidia.yml` to both commands, keeping the same `--env-file` and file set for `pull` and `up`. The NVIDIA overlay provides the GPU device reservation; the digest override selects the immutable worker image.

## Mirror update rehearsal

Keep `main` a fast-forward mirror of `upstream/main`. For each sync, fetch upstream and fast-forward `main`, then create an integration candidate from `podcast` and merge the refreshed `main` into that candidate. Validate the composed result on the candidate before proposing its merge to `podcast` through the normal protected-branch review flow. Never merge fork work into mirror `main` or bypass branch protection.

A local ancestry rehearsal can use a disposable synthetic upstream commit: create a temporary commit atop the mirror, fast-forward a temporary mirror ref to it, then merge that ref into a temporary candidate based on `podcast`. Confirm the candidate includes the exact `podcast` base and synthetic mirror update, then discard the temporary refs. No remote refs are changed.

## Upstream topic ledger

Open upstream pull requests and their topic heads as of this ledger:

- [Media metadata #1](https://github.com/tapry/tapry/pull/1): `feat/media-metadata` at `51278ca00a5329cb6d8ade314168529fd221adb9`.
- [Speaker panel #2](https://github.com/tapry/tapry/pull/2): `feat/speaker-panel` at `5ade235be34162fcd18bdd45d273848f32f22056`.
- [NVIDIA H.264 encoding #3](https://github.com/tapry/tapry/pull/3): `feat/video-encoder` at `6528446fa479096861c195cc7923a18a5943bea2`.
- [YouTube streaming #4](https://github.com/tapry/tapry/pull/4): `feat/youtube-live` at `d424f4e3f65e1a0b05726cce734252f7a928d788`.

After prerequisite topics land, refresh the mirror and replay dependent topic commits onto it. Split review in dependency order: AAC delivery, archive renderer, archive settings, archive quality and profile snapshot, archive audio, then NVDEC on the NVIDIA encoding and archive renderer prerequisites. Review each replay with `git range-diff` and retire equivalent fork commits after the upstream merges. Fork release configuration and frame graph plan commits remain on `podcast`.
