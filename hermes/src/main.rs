use hermes::{
    config::Config,
    handlers::{build_router, AppState},
    producer::KafkaProducer,
};
use std::sync::Arc;
use tokio::signal;
use tower_http::cors::CorsLayer;
use tower_http::limit::RequestBodyLimitLayer;

#[tokio::main]
async fn main() {
    hermes::logging::init();

    let config = Config::from_env().unwrap_or_else(|e| {
        tracing::error!(err = %e, "config error");
        std::process::exit(1);
    });

    let port = config.port;
    let timeout_ms = config.kafka_connection_timeout_ms;

    let producer = KafkaProducer::new(&config.kafka_brokers).unwrap_or_else(|e| {
        tracing::error!(err = %e, "failed to create Kafka producer");
        std::process::exit(1);
    });

    producer.wait_ready(timeout_ms).unwrap_or_else(|e| {
        tracing::error!(err = %e, "Kafka producer failed to become ready");
        std::process::exit(1);
    });

    let state = AppState {
        producer: Arc::new(producer),
        config: Arc::new(config),
        http_client: reqwest::Client::new(),
    };

    let app = build_router(state)
        .layer(CorsLayer::permissive())
        .layer(RequestBodyLimitLayer::new(5 * 1024 * 1024));

    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{}", port))
        .await
        .unwrap_or_else(|e| {
            tracing::error!(port, err = %e, "failed to bind port");
            std::process::exit(1);
        });

    tracing::info!(port, "listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("Server error");
}

async fn shutdown_signal() {
    let ctrl_c = async {
        signal::ctrl_c()
            .await
            .expect("Failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("Failed to install SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    tracing::info!("shutdown signal received, draining");
}
