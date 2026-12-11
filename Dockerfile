# syntax=docker/dockerfile:1

# The build stage runs on the builder's own platform: its output is plain JavaScript, and no dependency has a native
# part or an install script. The runtime stage only copies, so building it for another platform needs no emulation.
FROM --platform=$BUILDPLATFORM node:22.23.4-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev && mkdir /data

FROM node:22.23.4-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d
# Filled in by the release build from package.json, package-lock.json and git.
ARG SDK_VERSION
ARG LIBRARY_VERSION
ARG REVISION
# The repository GHCR links the package to; a build from this source keeps the default.
ARG IMAGE_SOURCE=https://github.com/dmarket/p2p-sdk
LABEL org.opencontainers.image.title="dmarket-p2p-sdk" \
      org.opencontainers.image.description="Headless seller client for DMarket P2P trading" \
      org.opencontainers.image.source="${IMAGE_SOURCE}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${SDK_VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      com.dmarket.p2p-tracker-headless.version="${LIBRARY_VERSION}"
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY LICENSE THIRD_PARTY_NOTICES.md ./
# Owned by the image's user, so a named volume mounted here starts out writable by it.
COPY --from=build --chown=node:node /data /data
USER node
VOLUME /data
EXPOSE 8790
# The config file's path comes in DMARKET_SDK_CONFIG. The SDK handles SIGTERM itself: `docker stop` exits 0.
# Unhealthy only while GET /v2/live does not answer 200, i.e. while the process is not serving: an account that is down
# or none pushed yet does not make it so. It reads the port and the socket path from the same config file as the SDK
# and sends no secret, so none is in the image.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["node", "dist/healthcheck.js"]
# The process holds every pushed secret in memory, so nothing may copy it out: no core dump (`ulimit -c 0`, the hard
# limit too, before Node starts), no inspector opened by SIGUSR1 (`--disable-sigusr1`), and a JavaScript heap capped
# at 1 GiB so a runaway heap ends the process at once instead of growing into the memory the provers need. Measured at
# 400 accounts and 200 live deals over 25 hours, the heap after garbage collection held at 107-110 MB and the resident
# size at 266-279 MB: the cap is about ten times the working heap. The prover
# processes are started with their own flags and do not inherit these. `exec` keeps Node as the process that gets
# SIGTERM; the config path, when given, is passed on.
ENTRYPOINT ["/bin/sh", "-c", "ulimit -c 0 && exec node --disable-sigusr1 --max-old-space-size=1024 dist/main.js \"$@\"", "dmarket-p2p-sdk"]
