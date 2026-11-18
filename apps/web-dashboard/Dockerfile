FROM node:22-bookworm-slim AS builder

WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/api-server/package.json ./apps/api-server/package.json
COPY apps/web-dashboard/package.json ./apps/web-dashboard/package.json
COPY services/media-engine/recorder/package.json ./services/media-engine/recorder/package.json

RUN pnpm --filter @vms/web-dashboard install --frozen-lockfile

COPY apps/web-dashboard ./apps/web-dashboard
RUN pnpm --filter @vms/web-dashboard run build

FROM nginxinc/nginx-unprivileged:1.27-alpine

COPY apps/web-dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web-dashboard/dist /usr/share/nginx/html

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
