FROM node:22-bookworm-slim AS builder

WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/api-server/package.json ./apps/api-server/package.json
COPY apps/web-dashboard/package.json ./apps/web-dashboard/package.json
COPY services/media-engine/recorder/package.json ./services/media-engine/recorder/package.json

RUN pnpm --filter @vms/api-server install --frozen-lockfile

COPY apps/api-server ./apps/api-server
RUN pnpm --filter @vms/api-server run build \
    && pnpm --filter @vms/api-server deploy --prod --legacy /prod/api-server

FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app/apps/api-server

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 appuser \
    && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin appuser

COPY --from=builder /prod/api-server ./
RUN mkdir -p /data/raw /data/compressed /data/tmp /data/models \
    && chown -R 10001:10001 /app /data

USER 10001:10001

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --retries=5 --start-period=10s \
  CMD curl -f http://127.0.0.1:3000/readyz || exit 1

CMD ["node", "dist/index.js"]
