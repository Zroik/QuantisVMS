FROM node:22-bookworm-slim AS builder

WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/api-server/package.json ./apps/api-server/package.json
COPY apps/web-dashboard/package.json ./apps/web-dashboard/package.json
COPY services/media-engine/recorder/package.json ./services/media-engine/recorder/package.json

RUN pnpm --filter @vms/recorder install --frozen-lockfile

COPY services/media-engine/recorder ./services/media-engine/recorder
RUN pnpm --filter @vms/recorder run build \
    && pnpm --filter @vms/recorder deploy --prod --legacy /prod/recorder

FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app/services/media-engine/recorder

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 appuser \
    && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin appuser

COPY --from=builder /prod/recorder ./
RUN mkdir -p /data/raw /data/compressed /data/tmp \
    && chown -R 10001:10001 /app /data

USER 10001:10001

ENTRYPOINT []
CMD ["node", "dist/main.js"]
