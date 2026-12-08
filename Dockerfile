FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
ARG DISTRIBUTION=custom
ARG BUILD_NUMBER
ARG SOURCE_REVISION
RUN bun scripts/write-build-metadata.ts
RUN bun run build

FROM oven/bun:1.4.4 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.4.4-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
ARG DISTRIBUTION=custom
ARG BUILD_NUMBER
ARG SOURCE_REVISION
LABEL io.ditzytavern.distribution=$DISTRIBUTION io.ditzytavern.build-number=$BUILD_NUMBER org.opencontainers.image.revision=$SOURCE_REVISION org.opencontainers.image.source="https://github.com/TanJeeSchuan/DitzyTavern"
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY tsconfig.json ./
COPY src/server ./src/server
COPY src/shared ./src/shared
COPY src/boxes ./src/boxes
COPY src/box-sdk ./src/box-sdk
COPY src/client/box-windows/frame.ts src/client/box-windows/frame.css ./src/client/box-windows/
COPY src/styles/theme.css ./src/styles/
COPY --from=build /app/src/server/build-metadata.json ./src/server/build-metadata.json
RUN mkdir data && chown bun:bun data
USER bun
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=10s --start-period=20s --start-interval=5s --retries=3 CMD code=$(curl --noproxy '*' -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT:-3000}/api/health") && [ "$code" = 200 ]
CMD ["bun", "src/server/index.ts"]
