FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends util-linux ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY web ./web
COPY scripts/run.sh ./scripts/run.sh
ENV NODE_ENV=production
EXPOSE 3001
STOPSIGNAL SIGTERM
CMD ["bash", "scripts/run.sh"]
