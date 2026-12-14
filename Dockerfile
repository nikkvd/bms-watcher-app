FROM mcr.microsoft.com/playwright:v1.50.1-noble

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.server.json ./
COPY server ./server
COPY web ./web

RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_PATH=/app/data/bms-watcher.db

EXPOSE 3000

CMD ["node", "dist/server/index.js"]
