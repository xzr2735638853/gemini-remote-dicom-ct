FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund --registry=https://registry.npmjs.org

COPY tsconfig.json tsconfig.server.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=7860
ENV DICOM_CACHE_DIR=/tmp/dicom_cache

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmjs.org

COPY --from=builder /app/dist ./dist

# Hugging Face Spaces 默认以 uid=1000 非 root 用户运行容器
RUN mkdir -p /tmp/dicom_cache && chmod -R 777 /tmp/dicom_cache && chown -R 1000:1000 /app
USER 1000

EXPOSE 7860
CMD ["node", "dist/server/index.js"]
