# Build context is the repo root: docker build -f apps/docs/Dockerfile -t pullcast-docs .
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder
RUN npm install -g pnpm@12.16.1
WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/docs/package.json apps/docs/package.json
COPY packages/pullcast/package.json packages/pullcast/package.json
RUN pnpm install --frozen-lockfile --filter pullcast-docs...
COPY apps/docs apps/docs
ARG DOCS_URL
ENV NEXT_TELEMETRY_DISABLED=1 DOCS_URL=$DOCS_URL
RUN pnpm --filter pullcast-docs build

# Runs as the unprivileged nginx user (uid 101).
FROM nginxinc/nginx-unprivileged:1.30-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
COPY apps/docs/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/docs/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=builder /app/apps/docs/out /usr/share/nginx/html
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD wget -qO- http://127.0.0.1:3000/ >/dev/null || exit 1
