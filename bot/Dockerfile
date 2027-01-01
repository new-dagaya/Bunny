# Production Docker image for Render (Debian Bookworm Slim + Node 20)
FROM node:20-bookworm-slim

# Install Python 3, pip, ffmpeg, and CA certificates required for yt-dlp & audio conversion
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install Deno binary so yt-dlp can solve YouTube JS signature challenges cleanly
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# Install latest yt-dlp globally (safe inside isolated container)
RUN pip3 install --no-cache-dir --break-system-packages "yt-dlp[default]"

WORKDIR /app

# Install production Node.js dependencies first for better Docker layer caching
COPY package*.json ./
RUN npm install --omit=dev

# Copy bot source files
COPY . .

# Ensure session auth folder exists
RUN mkdir -p /app/auth_info

ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=320"
ENV PORT=3000

EXPOSE 3000

CMD ["node", "index.js"]
