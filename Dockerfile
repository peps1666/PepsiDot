FROM node:22-bookworm AS build
WORKDIR /app
ENV CI=true
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm build
RUN mkdir /runtime && cp package.json pnpm-lock.yaml /runtime/ \
    && pnpm --dir /runtime install --prod --frozen-lockfile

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
ENTRYPOINT ["node", "/app/dist/apps/cli/index.js"]
CMD ["gateway-worker", "--standalone"]
