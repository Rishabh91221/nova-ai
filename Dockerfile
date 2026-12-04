# Nova AI container. Build: docker build -t nova-ai .
# Run:   docker run -p 127.0.0.1:3000:3000 -v nova-data:/data nova-ai
# Then open http://127.0.0.1:3000 and create the first account. Use docker-compose.yml for
# settings such as NOVA_DB_KEY (see the README).
FROM node:22-bookworm-slim

# Optional document, OCR and media tools. Nova detects them at runtime and reports any that are missing.
RUN apt-get update && apt-get install -y --no-install-recommends \
      poppler-utils pandoc tesseract-ocr tesseract-ocr-eng ffmpeg unzip zip tar git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies: only the optional encrypted-database driver, which ships prebuilt binaries
# for Linux x64 and arm64.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY server ./server
COPY web ./web

ENV NODE_ENV=production \
    NOVA_HOST=0.0.0.0 \
    NOVA_PORT=3000 \
    NOVA_DATA_DIR=/data

RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
EXPOSE 3000

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.NOVA_PORT || 3000) + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/src/index.js"]
