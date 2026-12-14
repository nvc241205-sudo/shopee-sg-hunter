FROM node:22-alpine

# Cài Chromium trên Linux Server để chạy nhiều tiến trình Chrome Headless kèm Extension ngay trong Docker
RUN apk add --no-cache \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont

WORKDIR /app

COPY server/package.json ./server/
RUN cd server && npm install --omit=dev

COPY server/src ./server/src
COPY extension ./extension

RUN mkdir -p /data
ENV PORT=8787
ENV DATA_DIR=/data
ENV CHROME_BIN=/usr/bin/chromium-browser

EXPOSE 8787

WORKDIR /app/server
CMD ["node", "src/index.js"]
