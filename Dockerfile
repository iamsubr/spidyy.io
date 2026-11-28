# Headless Spidyy runtime + Market Knowledge API (no desktop UI).
# Build:  docker build -t spidyy-api .
# Run:    docker run -p 8787:8787 -e SPIDYY_ADMIN_TOKEN=... -v spidyy-data:/data spidyy-api
FROM node:24-slim AS build
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.node.json ./
COPY src ./src
RUN npx tsc -p tsconfig.node.json

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    SPIDYY_DATA_DIR=/data SPIDYY_API_HOST=0.0.0.0 SPIDYY_API_PORT=8787 SPIDYY_HEADLESS=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8787/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/runtime/server.js"]
