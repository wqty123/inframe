#[cfg(windows)]
use crate::protocol::{
    ActPrepareResult, ActionOp, METHOD_ACT_COMMIT, METHOD_ACT_PREPARE, METHOD_ACT_PREVIEW,
    METHOD_ACT_ROLLBACK,
};
use crate::protocol::{
    ObserveRequest, PaintOperation, RpcRequest, RpcResponse, METHOD_OBSERVE, METHOD_PAINT,
    METHOD_SHUTDOWN,
};
use serde_json::Value;
use std::sync::Arc;

pub struct Layer1Daemon {
    pub overlay: crate::overlay::OverlayHandle,
    pub sense: crate::sense::SenseHandle,
    #[cfg(windows)]
    pub actions: crate::act::ActionExecutor,
}

impl Layer1Daemon {
    pub fn start() -> Result<Self, String> {
        let overlay = crate::overlay::OverlayHandle::spawn()?;
        let sense = match crate::sense::SenseHandle::start() {
            Ok(sense) => sense,
            Err(err) => {
                let _ = overlay.shutdown();
                return Err(err);
            }
        };
        Ok(Self {
            overlay,
            sense,
            #[cfg(windows)]
            actions: crate::act::ActionExecutor::new(),
        })
    }

    pub fn handle_rpc(
        &self,
        request: &RpcRequest,
        shutdown: &tokio::sync::watch::Sender<bool>,
    ) -> RpcResponse {
        let id = request.id.unwrap_or(0);
        match request.method.as_str() {
            METHOD_OBSERVE => {
                match serde_json::from_value::<ObserveRequest>(request.params.clone()) {
                    Ok(params) => match self.sense.observe(&params) {
                        Ok(result) => {
                            RpcResponse::ok(id, serde_json::to_value(result).unwrap_or(Value::Null))
                        }
                        Err(err) => RpcResponse::err(id, -32010, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.observe params: {err}"),
                    ),
                }
            }
            METHOD_PAINT => {
                match serde_json::from_value::<PaintOperation>(request.params.clone()) {
                    Ok(op) => match self.overlay.apply(op) {
                        Ok(()) => RpcResponse::ok(id, serde_json::json!({"ok": true})),
                        Err(err) => RpcResponse::err(id, -32011, err),
                    },
                    Err(err) => {
                        RpcResponse::err(id, -32602, format!("invalid layer1.paint params: {err}"))
                    }
                }
            }
            #[cfg(windows)]
            METHOD_ACT_PREPARE => {
                match serde_json::from_value::<ActionOp>(request.params.clone()) {
                    Ok(op) => match self.actions.prepare(&op) {
                        Ok(token) => RpcResponse::ok(
                            id,
                            serde_json::to_value(ActPrepareResult { token }).unwrap_or(Value::Null),
                        ),
                        Err(err) => RpcResponse::err(id, -32012, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.act.prepare params: {err}"),
                    ),
                }
            }
            #[cfg(windows)]
            METHOD_ACT_PREVIEW | METHOD_ACT_COMMIT | METHOD_ACT_ROLLBACK => {
                let token = request
                    .params
                    .get("token")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if token.is_empty() {
                    return RpcResponse::err(id, -32602, "missing token");
                }
                let result = match request.method.as_str() {
                    METHOD_ACT_PREVIEW => self.actions.preview(&token),
                    METHOD_ACT_COMMIT => self.actions.commit(&token),
                    _ => self.actions.rollback(&token),
                };
                match result {
                    Ok(()) => RpcResponse::ok(id, serde_json::json!({"ok": true})),
                    Err(err) => RpcResponse::err(id, -32013, err),
                }
            }
            METHOD_SHUTDOWN => {
                let _ = shutdown.send(true);
                RpcResponse::ok(id, serde_json::json!({"ok": true}))
            }
            method => RpcResponse::err(id, -32601, format!("method not found: {method}")),
        }
    }

    pub fn shutdown(self) {
        self.sense.shutdown();
        if let Err(err) = self.overlay.shutdown() {
            tracing::warn!(error = %err, "overlay shutdown failed");
        }
    }
}

pub fn encode_response(response: &RpcResponse) -> Result<String, serde_json::Error> {
    serde_json::to_string(response)
}

pub fn parse_request(line: &str) -> Result<RpcRequest, serde_json::Error> {
    serde_json::from_str(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newline_delimited_json_rpc_roundtrip() {
        let request = RpcRequest::new(3, METHOD_PAINT, serde_json::json!({"op":"clear_all"}));
        let line = serde_json::to_string(&request).unwrap();
        let decoded = parse_request(&line).unwrap();
        assert_eq!(decoded.method, METHOD_PAINT);
        let response = RpcResponse::ok(3, serde_json::json!({"ok":true}));
        assert!(encode_response(&response).unwrap().contains("\"ok\":true"));
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::windows::named_pipe::ServerOptions;
    use tokio::sync::watch;

    pub async fn run_ipc_server(
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        loop {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            let server = ServerOptions::new()
                .create(crate::protocol::PIPE_NAME)
                .map_err(|err| format!("named pipe creation failed: {err}"))?;
            tokio::select! {
                connected = server.connect() => {
                    connected.map_err(|err| format!("named pipe connect failed: {err}"))?;
                    let daemon = daemon.clone();
                    let shutdown_tx = shutdown_tx.clone();
                    tokio::spawn(async move {
                        if let Err(err) = handle_pipe_client(server, daemon, shutdown_tx).await {
                            tracing::warn!(error = %err, "layer1 IPC client ended with error");
                        }
                    });
                }
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return Ok(());
                    }
                }
            }
        }
    }

    async fn handle_pipe_client(
        pipe: tokio::net::windows::named_pipe::NamedPipeServer,
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
    ) -> Result<(), String> {
        let (read_half, mut write_half) = tokio::io::split(pipe);
        let mut lines = BufReader::new(read_half).lines();
        while let Some(line) = lines
            .next_line()
            .await
            .map_err(|err| format!("IPC read failed: {err}"))?
        {
            if line.trim().is_empty() {
                continue;
            }
            let daemon = daemon.clone();
            let shutdown_tx = shutdown_tx.clone();
            let response = tokio::task::spawn_blocking(move || match parse_request(&line) {
                Ok(request) => daemon.handle_rpc(&request, &shutdown_tx),
                Err(err) => RpcResponse::err(0, -32700, format!("parse error: {err}")),
            })
            .await
            .map_err(|err| format!("IPC worker join failed: {err}"))?;
            let mut encoded =
                encode_response(&response).map_err(|err| format!("IPC encode failed: {err}"))?;
            encoded.push('\n');
            write_half
                .write_all(encoded.as_bytes())
                .await
                .map_err(|err| format!("IPC write failed: {err}"))?;
        }
        Ok(())
    }
}

#[cfg(windows)]
pub use platform::run_ipc_server;

#[cfg(not(windows))]
pub async fn run_ipc_server(
    _daemon: Arc<Layer1Daemon>,
    _shutdown_tx: tokio::sync::watch::Sender<bool>,
    _shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    Err("win-layer1 IPC is only available on Windows named pipes".into())
}
