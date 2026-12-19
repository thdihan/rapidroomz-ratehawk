# Production-like image (Node 22 LTS). Same image runs the API (default) or the worker.
FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
COPY knexfile.js ./
USER node
EXPOSE 8090
CMD ["node", "src/server.js"]
