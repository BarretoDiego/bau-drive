FROM node:22-bookworm-slim AS web

WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci
COPY shared ./shared
COPY web ./web
RUN npm --workspace web run build

FROM rust:1.96-bookworm AS server

WORKDIR /build
COPY server/rust/Cargo.toml server/rust/Cargo.lock ./
COPY server/rust/src ./src
RUN cargo build --release --locked

FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    poppler-utils \
    tesseract-ocr \
    tesseract-ocr-por \
    tesseract-ocr-eng \
    rclone \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --create-home node \
  && install -d -o node -g node -m 0700 /data

WORKDIR /app
COPY --from=server /build/target/release/baud /usr/local/bin/baud
COPY --from=web /app/web/dist ./web/dist
USER node

ENV ARQUIVOTECA_HOST=127.0.0.1
ENV ARQUIVOTECA_PORT=4520
ENV ARQUIVOTECA_DATA_DIR=/data
ENV ARQUIVOTECA_WEB_DIST_DIR=/app/web/dist

EXPOSE 4520

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl --fail --silent --show-error "http://127.0.0.1:${ARQUIVOTECA_PORT}/healthz"

CMD ["baud"]
