FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    curl \
    git \
    unzip \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && pip3 install --break-system-packages -U yt-dlp

WORKDIR /app

COPY bot/package*.json ./
RUN npm install --legacy-peer-deps

COPY bot/ ./

ENV PORT=8000
ENV NODE_OPTIONS="--max-old-space-size=400"
EXPOSE 8000

CMD ["node", "index.js"]
