# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24.24.0-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f AS frontend
WORKDIR /src
COPY frontend-react/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-fund --no-audit
COPY frontend-react/ ./
RUN CENTS_PRODUCT_BUILD=1 npm run build

FROM rust:1.98.1-alpine3.24@sha256:7cc1c22d77d9432f7fe012a70e6d3e555af54c2a6832700ed7d553f1769ae89f AS backend
ARG TARGETARCH
WORKDIR /src
RUN apk add --no-cache build-base pkgconf openssl-dev perl
# Link SQLCipher and WebAuthn to the same system OpenSSL as the runtime.
ENV RUSTFLAGS="-C target-feature=-crt-static"
COPY backend-rust/ ./
# Keep bank-sync separate to avoid enabling arbitrary_precision in its JSON parser.
# BuildKit can restore older source mtimes on a newer target cache.
RUN --mount=type=cache,id=cents-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=cents-target-musl-${TARGETARCH},target=/src/target,sharing=locked \
    set -eu; \
    find . -path ./target -prune -o -type f -exec touch {} +; \
    cargo build --locked --release -j 2 -p bank-sync --bin bank-sync; \
    cargo build --locked --release -j 2 -p cents-storage --bin cents-storage -p backend-rust -p backend-rust-server \
      -p backend-rust-health -p backup-rust -p ledger-sqlite-migrations -p portable-rust \
      --bin backend-rust --bin backend-rust-server --bin backend-rust-health \
      --bin backup-rust --bin ledger-sqlite-migrations --bin audit_finances \
      --bin portable-import --bin portable-export; \
    cd target/release; \
    install -Dm755 -t /out cents-storage backend-rust backend-rust-server backend-rust-health \
      bank-sync backup-rust ledger-sqlite-migrations audit_finances portable-import portable-export

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS runtime
RUN apk upgrade --no-cache && apk add --no-cache bash ca-certificates openssl tzdata tar libgcc coreutils
ARG SOURCE_REVISION=local
ARG SOURCE_INPUTS=local
LABEL org.opencontainers.image.title="Cents" \
      org.opencontainers.image.authors="Alejandro Regidor Orellana" \
      org.opencontainers.image.source="https://github.com/alexregii/cents-finance" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      io.github.alexregii.cents.source-sha256=$SOURCE_INPUTS \
      org.opencontainers.image.revision=$SOURCE_REVISION
WORKDIR /app
COPY --from=backend /out/ /usr/local/bin/
COPY --from=frontend /src/dist/ /app/public/
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY docs/DJANGO-LICENSE.txt docs/DEPENDENCY-LICENSES.txt ./docs/
COPY --chmod=755 backend-rust/runtime/*.sh /app/
RUN install -d -o 10001 -g 10001 -m 700 /app/state /app/keys
ENV CENTS_KEY_FILE=/app/keys/storage.key CENTS_STANDALONE=1 APP_STATIC_DIR=/app/public APP_BASE_DIR=/app/state APP_PORT=8080
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --start-period=10s --timeout=5s --retries=3 CMD backend-rust-health --port "$APP_PORT"
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["web"]
