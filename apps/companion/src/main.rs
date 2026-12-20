use std::net::SocketAddr;

use emify_companion::{build_router, init_state, CompanionConfig};
use tracing::info;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,emify_companion=debug".into()),
        )
        .init();

    let cfg = CompanionConfig::from_env();
    let addr: SocketAddr = cfg.bind_addr.parse().expect("invalid EMIFY_BIND address");
    let state = init_state(cfg)
        .await
        .expect("failed to initialize Emify Companion state");
    let app = build_router(state);

    info!("Emify Companion listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("failed to bind Companion TCP listener");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .expect("Companion server terminated unexpectedly");
}
