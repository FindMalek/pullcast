# Build context is the repo root: docker build -f apps/server/Dockerfile -t pullcast .
# The build output is plain JavaScript, so the builder runs natively and only the runtime stage is per platform.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder
RUN npm install -g pnpm@12.16.1
WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/pullcast/package.json packages/pullcast/package.json
RUN pnpm install --frozen-lockfile --filter pullcast
COPY packages/pullcast packages/pullcast
RUN pnpm --filter pullcast build \
  && pnpm --filter pullcast deploy --legacy --prod /out
COPY apps/server/no-native-deps.mjs /tmp/no-native-deps.mjs
RUN node /tmp/no-native-deps.mjs /out/node_modules

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
LABEL org.opencontainers.image.source="https://github.com/FindMalek/pullcast" \
  org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 PULLCAST_DATA_DIR=/data
WORKDIR /app
COPY --from=builder /out/package.json package.json
COPY --from=builder /out/node_modules node_modules
COPY --from=builder /out/dist dist
RUN mkdir -m 700 /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
# Probes the address the server binds; a wildcard bind is probed on loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=2s \
  CMD host="${HOST:-0.0.0.0}"; \
  case "$host" in 0.0.0.0|::) host=127.0.0.1 ;; *:*) host="[$host]" ;; esac; \
  wget -qO /dev/null "http://$host:${PORT}/healthz" || exit 1
CMD ["node", "dist/cli/index.js", "serve"]
