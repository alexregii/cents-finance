# Releasing Cents

The [container workflow](../.github/workflows/release.yml) builds a candidate
first. A release tag promotes the same tested images. This lets users download
a Compose file with a fixed multi-platform digest from the release itself.

## Prepare a candidate

1. Set the version in the frontend package and lock file, citation, changelog,
   readmes and release documentation. Keep the current image pins, download
   URLs and checksums in Compose, `deploy/install.sh` and `AGENTS.md`
   together until the new image digest is available.
2. Run the [contributor checks](../CONTRIBUTING.md#before-opening-a-pull-request)
   and the [release checks](audit-0.1.0.md). Check for secrets in the full
   proposed Git tree, including example data, screenshots and scripts.
3. Push the candidate to a trusted branch. Run **Container** with
   `workflow_dispatch` on that branch. Keep publication permissions off untrusted
   pull requests. AMD64 and ARM64 build on separate native runners. Both must
   pass `scripts/smoke.py` before the combined candidate is available.
   The Ubuntu runners use [Skopeo](https://github.com/containers/skopeo/blob/main/docs/skopeo-copy.1.md)
   to upload the saved image. The job compares its registry configuration digest
   with the local image ID before publishing the two-platform index.

Inspect the candidate index. Replace `CANDIDATE_COMMIT` with its full commit ID.

```sh
image=ghcr.io/alexregii/cents-finance
docker buildx imagetools inspect "$image:sha-CANDIDATE_COMMIT"
```

## Pin and verify

Use the top-level index digest for `image` in [Compose](../compose.yml), the
[demo](../docker-compose.demo.yml) and the [NAS template](../deploy/compose.yaml).
Update the download URL in `deploy/install.sh` to use the same release tag.
The format is `ghcr.io/alexregii/cents-finance:vX.Y.Z@sha256:…`. Refresh the
SHA-256 of `compose.yml` in [install.sh](../deploy/install.sh). Then update
the two release URLs and SHA-256 values in [AGENTS.md](../AGENTS.md).
Use a fresh Docker project to rehearse installation and recovery.

```sh
sha256sum compose.yml deploy/install.sh
sh scripts/check-installers.sh
docker compose config --images
docker compose -f docker-compose.demo.yml config --images
```

After committing, compare `sh scripts/image-inputs.sh` at the candidate and the
release commit. The tree hash covers the Dockerfile, build filters, complete
backend and frontend trees and bundled notices. Repeat the candidate build
if it changes. The image carries this value as `io.github.alexregii.cents.source-sha256`
and the version tag as `org.opencontainers.image.revision`.

## Publish and verify the downloads

Push an annotated `vX.Y.Z` tag for the approved release commit. The tag job
pulls by digest, checks the architecture and source label, repeats the smoke
test and saves an offline archive per architecture. The final job promotes
the verified index to version, minor version, commit and `latest` tags for a
stable release. Confirm the final digest and both Linux architectures.

Create a draft GitHub release. Attach `compose.yml`, `docker-compose.demo.yml`,
`install.sh` and the two `cents-linux-*.tar.gz` files produced by the tag job.
Generate a CycloneDX inventory from the clean release tree, including
development packages. Use Trivy on the exact child manifest of each
architecture for a separate runtime inventory. Attach `cents-X.Y.Z.cdx.json`,
`cents-linux-amd64.cdx.json` and `cents-linux-arm64.cdx.json`. Inspect the
reports for private paths before uploading. Include `SHA256SUMS` covering
all attached files except the checksum list itself.
After publication, check the downloads and GHCR pull without credentials, run
[offline installation](operations.md#offline-installation) with network pulls
disabled and verify the [server installer](../deploy/README.md) on an empty
test project. Keep the old image, volumes and independent key backup available
until recovery and data integrity checks pass.
