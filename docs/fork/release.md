# Fork release

Fork updates on `podcast` run the inherited CPU CI and Docker build checks. Public pull requests use the inherited `ubuntu-24.04` runners; no GPU runner or secret is required.

To publish a fork build, run **Fork release** from the Actions tab on the `podcast` branch and enter the version from `package.json` without a prefix. The workflow publishes `fork-VERSION` tags under the repository owner's GHCR namespace and records the immutable manifest digest for each image in the run summary. Pin deployments to those `ghcr.io/OWNER/tapry-web@sha256:...` and `ghcr.io/OWNER/tapry-caddy@sha256:...` references. The inherited `v*.*.*` release remains reserved for upstream releases.

## Mirror update rehearsal

Keep `main` as the upstream mirror. For each sync, fetch upstream and fast-forward `main`; create or refresh an integration candidate from `main`, then merge `main` into `podcast` and validate the composed tree there. Carry fork-only changes on topics and retire them when upstream includes equivalent behavior. Do not merge fork work into mirror `main`.

A local ancestry rehearsal can use a disposable synthetic upstream commit: create a temporary commit atop the mirror, fast-forward a temporary mirror ref to it, then merge that ref into a temporary candidate based on `podcast`. Confirm candidate ancestry contains both the exact base and synthetic mirror update, and discard the temporary refs. This does not push or alter `main`.
