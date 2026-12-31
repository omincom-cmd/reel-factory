FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fontconfig ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TZ=Asia/Kolkata

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY dashboard ./dashboard
COPY database ./database
COPY desks ./desks
COPY shared ./shared
COPY worker ./worker
COPY assets ./assets
COPY README.md .env.example ./

RUN mkdir -p /app/data/storage /app/data/renders

EXPOSE 3000
VOLUME ["/app/data"]

CMD ["node", "server.js"]
