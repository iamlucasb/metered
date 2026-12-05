# The stack test's tools image (deploy/test/stack-test.ts), never deployed:
# the fake providers, the fake models.dev, ECB and SMTP server beside the admin,
# the consuming app's probe, and the backup tools (sqlite3, age) to run
# deploy/backup.sh and deploy/restore.sh against the services' volumes.
# Build from the repository root:
#   docker build -f deploy/test/tools.Dockerfile -t metered-stacktest-tools .
# The base image is the services' build stage, pinned by digest.

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
RUN apt-get update \
  && apt-get install -y --no-install-recommends age sqlite3 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/admin/package.json apps/admin/
COPY packages/protocol/package.json packages/protocol/
RUN bun install --frozen-lockfile --production --ignore-scripts
# Bun resolves the protocol package to its sources by the `paths` of
# tsconfig.base.json; the package's `exports` name a build the image has not.
COPY tsconfig.base.json tsconfig.json ./
COPY apps/admin/tsconfig.json apps/admin/
COPY packages/protocol/src packages/protocol/src
COPY apps/admin/src/testing/dev-catalog.ts apps/admin/src/testing/fake-ecb.ts apps/admin/src/testing/fake-models-dev.ts apps/admin/src/testing/fake-smtp.ts apps/admin/src/testing/
COPY deploy deploy
