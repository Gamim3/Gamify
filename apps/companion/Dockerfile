FROM rust:1.85-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY apps/companion ./apps/companion
COPY apps/desktop-mobile/src-tauri ./apps/desktop-mobile/src-tauri
RUN cargo build --release --locked -p emify-companion

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates ffmpeg python3 python3-mutagen curl \
    && useradd --system --uid 10001 --create-home emify \
    && mkdir -p /data /music \
    && chown -R emify:emify /data /music \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/target/release/emify-companion /usr/local/bin/emify-companion
USER emify
EXPOSE 4534
ENTRYPOINT ["/usr/local/bin/emify-companion"]
