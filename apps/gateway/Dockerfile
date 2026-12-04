# The gateway image. Build from the repository root:
#   docker build -f apps/gateway/Dockerfile -t metered-gateway .
# Base images are pinned by digest; bump tag and digest together.
#
# The build stage runs on the builder's own platform: its output (sources and
# pure JavaScript dependencies) is the same for every target, so a
# multi-platform build needs no emulation. Revisit this if a dependency ever
# ships native code.

FROM --platform=$BUILDPLATFORM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/gateway/package.json apps/gateway/
COPY packages/protocol/package.json packages/protocol/
RUN bun install --frozen-lockfile --production --ignore-scripts
# Bun resolves the protocol package to its sources by the `paths` of
# tsconfig.base.json; the package's `exports` name a build the image has not.
COPY tsconfig.base.json ./
COPY apps/gateway/tsconfig.json apps/gateway/
COPY packages/protocol/src packages/protocol/src
COPY apps/gateway/src apps/gateway/src
RUN rm -rf apps/gateway/src/testing && find . -path ./node_modules -prune -o -name '*.test.ts' -exec rm {} + \
  && mkdir -p /data

FROM oven/bun:1.4.4-distroless@sha256:153a951ae40106e125898103e6e990ee0f38e6aee7f561029e26cf9fbed23470
WORKDIR /app
COPY --from=build /app /app
# The data volume is the only writable path (ADR 0007); run the container
# with a read-only root file system.
COPY --from=build --chown=65532:65532 /data /data
USER 65532:65532
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.PORT ?? '8080') + '/healthz'); process.exit(r.ok ? 0 : 1)"]
ENTRYPOINT ["bun", "apps/gateway/src/main.ts"]
