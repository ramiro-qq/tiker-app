use serde_json::Value;
use std::path::PathBuf;
use tauri::Manager;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};
pub(crate) const MAX_FRAME: usize = 1024 * 1024;
pub(crate) fn frame(line: &[u8]) -> Result<Value, String> {
    if line.len() > MAX_FRAME {
        return Err("Agent 协议消息超过 1 MiB".into());
    }
    let value: Value = serde_json::from_slice(line).map_err(|_| "Agent 协议 JSON 无效")?;
    if value["jsonrpc"] != "2.0" {
        return Err("Agent 协议版本无效".into());
    }
    if let Some(method) = value.get("method") {
        if !matches!(
            method.as_str(),
            Some("progress" | "host.model" | "host.search" | "host.fetch" | "host.github")
        ) {
            return Err("Agent 请求了未授权的宿主能力".into());
        }
    } else if value.get("id").is_none()
        || (value.get("result").is_none() && value.get("error").is_none())
    {
        return Err("Agent 响应格式无效".into());
    }
    Ok(value)
}
pub(crate) fn runtime_paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    if cfg!(debug_assertions) {
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let triple = env!("TIKER_RUNTIME_TARGET");
        let suffix = if cfg!(windows) { ".exe" } else { "" };
        return Ok((
            base.join(format!("binaries/tiker-node-{triple}{suffix}")),
            base.join("agent-runtime/dist/main.mjs"),
        ));
    }
    let exe = std::env::current_exe().map_err(|_| "应用路径不可用")?;
    let node = exe.parent().ok_or("应用路径无效")?.join(if cfg!(windows) {
        "tiker-node.exe"
    } else {
        "tiker-node"
    });
    let main = app
        .path()
        .resource_dir()
        .map_err(|_| "Agent 资源目录不可用")?
        .join("agent-runtime/dist/main.mjs");
    Ok((node, main))
}
pub(crate) async fn read_frame<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Vec<u8>, String> {
    let mut line = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| "读取Agent 运行时失败")?;
        if available.is_empty() {
            return Err("Agent 运行时意外退出，已保留本地运行状态".into());
        }
        let end = available.iter().position(|b| *b == b'\n');
        let count = end.map_or(available.len(), |i| i + 1);
        if line.len() + count > MAX_FRAME {
            return Err("Agent 协议消息超过 1 MiB".into());
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if end.is_some() {
            return Ok(line);
        }
    }
}
pub(crate) async fn write_frame<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(value).map_err(|_| "协议编码失败")?;
    if bytes.len() + 1 > MAX_FRAME {
        return Err("Agent 协议消息超过 1 MiB，请缩小学习范围".into());
    }
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .await
        .map_err(|_| "Agent 运行时连接中断")?;
    writer
        .flush()
        .await
        .map_err(|_| "Agent 运行时连接中断".into())
}
pub(crate) fn spawn_runtime(
    app: &tauri::AppHandle,
) -> Result<(ChildStdin, BufReader<ChildStdout>, Child), String> {
    let (node, main) = runtime_paths(app)?;
    let mut child = Command::new(node)
        .arg(main)
        .env_clear()
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Agent 运行时未准备，请重新构建应用运行资源")?;
    let stdin = child.stdin.take().ok_or("Agent 输入不可用")?;
    let stdout = BufReader::new(child.stdout.take().ok_or("Agent 输出不可用")?);
    Ok((stdin, stdout, child))
}
