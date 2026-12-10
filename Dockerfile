FROM node:22-bookworm AS build
WORKDIR /app
ENV CI=true
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/cli/package.json apps/cli/
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
COPY packages/channels/package.json packages/channels/
COPY packages/connectors/package.json packages/connectors/
COPY packages/core/package.json packages/core/
COPY packages/memory/package.json packages/memory/
COPY packages/router/package.json packages/router/
COPY packages/shared/package.json packages/shared/
COPY packages/tools/package.json packages/tools/
RUN pnpm install --frozen-lockfile
RUN mkdir /runtime \
    && cp package.json pnpm-lock.yaml pnpm-workspace.yaml /runtime/ \
    && cp --parents apps/*/package.json packages/*/package.json /runtime/ \
    && pnpm --dir /runtime install --prod --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-bookworm
WORKDIR /app
COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist/apps ./dist/apps
COPY --from=build /app/dist/packages ./dist/packages
COPY --from=build /app/apps/web/dist ./apps/web/dist
RUN node --input-type=module -e "import Database from 'better-sqlite3'; import { load } from 'sqlite-vec'; const db = new Database(':memory:'); load(db); db.prepare('SELECT vec_version()').get(); db.close();" \
    && mkdir /data && chown node:node /data
ENV PEPSIDOT_HOME=/data
VOLUME ["/data"]
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD node -e "fetch('http://127.0.0.1:19280/api/health').then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"
ENTRYPOINT ["node", "/app/dist/apps/cli/index.js"]
CMD ["gateway-worker", "--standalone"]
