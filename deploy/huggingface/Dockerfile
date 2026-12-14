# Hugging Face Space build: pulls the app from GitHub, so the Space repo holds only this file and its README.
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates git && rm -rf /var/lib/apt/lists/*
# Changes whenever main moves, so a Space rebuild picks up the newest commit instead of a cached clone.
ADD https://api.github.com/repos/taufan759/waspada-voice/commits/main /tmp/commit.json
RUN git clone --depth 1 https://github.com/taufan759/waspada-voice /app && cd /app && npm ci --omit=dev \
 && mkdir -p /app/data && chown node:node /app/data
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/app/data PORT=7860
USER node
EXPOSE 7860
CMD ["node", "src/server.js"]
