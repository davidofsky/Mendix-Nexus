# Build: full dependencies (Tailwind's Turbopack loader is a dev dependency).
FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# Run: production dependencies, git and mxcli (the sync clones apps and builds the catalog with them).
FROM node:24-slim
ARG MXCLI_VERSION=v0.33.1
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /usr/local/bin/mxcli \
      "https://github.com/mendixlabs/mxcli/releases/download/${MXCLI_VERSION}/mxcli-linux-${TARGETARCH:-amd64}" \
 && chmod +x /usr/local/bin/mxcli

WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY next.config.ts ./

# work/: git clones, data/: settings (MCP token). Both are volumes, owned by node so they are writable.
RUN mkdir work data && chown node:node work data
USER node

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["node_modules/.bin/next", "start"]
