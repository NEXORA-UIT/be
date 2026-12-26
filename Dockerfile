# syntax=docker/dockerfile:1

FROM node:22-slim AS builder
WORKDIR /app

RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY docs/api/openapi ./docs/api/openapi

RUN DATABASE_URL="postgresql://placeholder:placeholder@localhost:5432/placeholder?schema=public" npx prisma generate
RUN pnpm build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/prisma ./prisma
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/scripts ./scripts
COPY --from=builder --chown=node:node /app/docs/api/openapi ./docs/api/openapi

USER node

EXPOSE 3000

CMD ["sh", "-c", "echo 'CREATE EXTENSION IF NOT EXISTS vector;' | ./node_modules/.bin/prisma db execute --stdin --schema=prisma/schema.prisma && ./node_modules/.bin/prisma migrate deploy && (if [ \"$SEED_DEMO\" = \"true\" ]; then ./node_modules/.bin/tsx scripts/seed-demo.ts; fi) && exec node dist/server.js"]
