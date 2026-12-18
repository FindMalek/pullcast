# Build context is the repo root: docker build -f apps/docs/Dockerfile -t pullcast-docs .
FROM node:26-alpine AS builder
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

FROM nginx:1.29-alpine
COPY apps/docs/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/docs/out /usr/share/nginx/html
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD wget -qO- http://127.0.0.1:3000/ >/dev/null || exit 1
