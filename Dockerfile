# syntax=docker/dockerfile:1
#
# Bitdrum's hosted mode (`serve --http`) in a container. deploy/docker-compose.yml runs it on a server.
#
#   docker build --platform linux/amd64 -t bitdrum .
#
# Debian, not Alpine: better-sqlite3 and sodium-native are native modules built for glibc.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
# better-sqlite3 is compiled here when no prebuilt binary fits.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY scripts/build-signer.mjs scripts/
COPY src src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ENV NODE_ENV=production BITDRUM_HOME=/var/data PORT=8787
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
RUN mkdir -p /var/data && chown node:node /var/data
USER node
EXPOSE 8787
CMD ["node", "dist/cli.js", "serve", "--http"]
