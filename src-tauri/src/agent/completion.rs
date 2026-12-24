//! Chat Completions transport, streamed output validation and bounded retry.
use super::policy::*;
use crate::models::{Model, normalize};
use std::time::Duration;

pub async fn complete(
    model: &Model,
    api_key: &str,
    messages: serde_json::Value,
) -> Result<String, String> {
    complete_with_timeout(model, api_key, messages, MODEL_DEFAULT_TIMEOUT_SECS).await
}
pub async fn complete_with_timeout(
    model: &Model,
    api_key: &str,
    messages: serde_json::Value,
    seconds: u64,
) -> Result<String, String> {
    let model = normalize(model.clone())?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(MODEL_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(seconds))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let mut request = client
        .post(format!("{}/chat/completions", model.base_url))
        .json(&serde_json::json!({"model":model.model,"messages":messages,"stream":false}));
    if !api_key.is_empty() {
        request = request.bearer_auth(api_key);
    }
    let response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("模型响应超过 {seconds} 秒，请重试或更换模型")
        } else {
            "无法连接模型服务，请检查 Base URL 和网络".to_string()
        }
    })?;
    if !response.status().is_success() {
        return Err(completion_http_error(response.status().as_u16()));
    }
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "模型服务未返回有效 JSON")?;
    check_finish_reason(&value)?;
    value["choices"][0]["message"]["content"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .ok_or("模型未返回有效内容，请确认接口兼容 Chat Completions".into())
}
#[cfg(test)]
mod learning_stream_tests {
    use super::*;
    #[test]
    fn only_model_output_renews_idle_deadline() {
        let mut stream = CompletionStream::default();
        stream
            .feed(b": ping\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"\"}}]}\n\n")
            .unwrap();
        assert_eq!(stream.outputs, 0);
        for key in ["reasoning_content", "content"] {
            let data = serde_json::json!({"choices":[{"delta":{(key):"x"}}]});
            stream.feed(format!("data: {data}\n\n").as_bytes()).unwrap();
        }
        assert_eq!(stream.outputs, 2);
        assert_eq!(stream.text, "x");
    }

    #[test]
    fn streamed_completion_handles_split_utf8_and_ignores_reasoning() {
        let wire = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"private\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\ndata: [DONE]\n\n";
        let mut stream = CompletionStream::default();
        for byte in wire.as_bytes() {
            stream.feed(&[*byte]).unwrap();
        }
        assert_eq!(stream.finish().unwrap(), "你好");
    }
    #[test]
    fn interrupted_or_error_stream_cannot_be_used_as_completed_material() {
        let mut stream = CompletionStream::default();
        stream
            .feed(b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n")
            .unwrap();
        assert!(stream.finish().is_err());
        let mut stream = CompletionStream::default();
        assert!(
            stream
                .feed(b"data: {\"error\":{\"message\":\"failed\"}}\n\n")
                .is_err()
        );
    }
    #[tokio::test]
    async fn completion_accepts_streams_and_reports_incomplete_output() {
        use std::io::{Read, Write};
        for (body, expected) in [
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"教材\"}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                "教材",
            ),
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"部分教材\"},\"finish_reason\":\"length\"}]}\n\n",
                "输出长度上限",
            ),
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"部分教材\"}}]}\n\n",
                "连接中断",
            ),
            (
                r#"{"choices":[{"message":{"content":"部分教材"},"finish_reason":"length"}]}"#,
                "输出长度上限",
            ),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut buffer = [0; 8192];
                let mut request = Vec::new();
                loop {
                    let size = socket.read(&mut buffer).unwrap();
                    if size == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..size]);
                    if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length: usize = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|s| s.trim().parse().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                let kind = if body.starts_with("data:") {
                    "text/event-stream"
                } else {
                    "application/json"
                };
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
                // Split even inside UTF-8 characters, as real network frames may do.
                for byte in body.as_bytes() {
                    socket.write_all(&[*byte]).unwrap();
                }
            });
            let model: Model = serde_json::from_value(serde_json::json!({"id":"test", "name":"Test", "provider":"custom", "baseUrl":format!("http://{address}/v1"), "model":"test-model"})).unwrap();
            let mut observed = Vec::new();
            let result =
                complete_with_progress(&model, "test-key", serde_json::json!([]), 5, |text| {
                    observed.push(text.to_owned())
                })
                .await;
            if expected == "教材" {
                assert_eq!(result.unwrap(), expected);
                assert_eq!(observed.last().map(String::as_str), Some(expected));
                assert!(
                    observed
                        .iter()
                        .all(|text| !text.contains("reasoning_content"))
                );
            } else {
                assert!(result.unwrap_err().contains(expected));
            }
            server.join().unwrap();
        }
    }
}

// Only the public content delta is assembled. Provider reasoning fields are never surfaced.
#[derive(Default)]
struct CompletionStream {
    outputs: usize,
    pending: Vec<u8>,
    data: Vec<String>,
    text: String,
    done: bool,
}
impl CompletionStream {
    fn feed(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.pending.extend_from_slice(bytes);
        if self.pending.len() + self.text.len() > MAX_COMPLETION_BYTES {
            return Err("模型输出过大，请缩小学习范围".into());
        }
        while let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
            let line = self.pending.drain(..=end).collect::<Vec<_>>();
            let line = std::str::from_utf8(&line)
                .map_err(|_| "模型流编码无效")?
                .trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                self.event()?;
            } else if let Some(data) = line.strip_prefix("data:") {
                self.data.push(data.trim_start().to_owned());
            }
        }
        Ok(())
    }
    fn event(&mut self) -> Result<(), String> {
        if self.data.is_empty() || self.done {
            return Ok(());
        }
        let raw = std::mem::take(&mut self.data).join("\n");
        if raw == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let value: serde_json::Value =
            serde_json::from_str(&raw).map_err(|_| "模型流数据格式无效")?;
        if value.get("error").is_some() {
            return Err("模型服务在输出过程中返回错误，请重试或更换模型".into());
        }
        check_finish_reason(&value)?;
        let delta = &value["choices"][0]["delta"];
        // 心跳不续期；推理数据只计活动，不保存或展示。
        if ["content", "reasoning_content", "reasoning"]
            .iter()
            .any(|key| delta[*key].as_str().is_some_and(|s| !s.is_empty()))
        {
            self.outputs += 1;
        }
        if let Some(content) = delta["content"].as_str() {
            self.text.push_str(content);
        }
        Ok(())
    }
    fn finish(mut self) -> Result<String, String> {
        self.feed(b"\n\n")?;
        if !self.done || self.text.trim().is_empty() {
            return Err("模型连接中断或未返回完整内容，草稿已保留，请重试".into());
        }
        Ok(self.text)
    }
}
fn check_finish_reason(value: &serde_json::Value) -> Result<(), String> {
    match value["choices"][0]["finish_reason"].as_str() {
        Some("length") => Err(
            "模型达到输出长度上限，材料未生成完整，请缩小学习范围或更换支持更长输出的模型".into(),
        ),
        Some("content_filter") => Err("模型服务的内容过滤中止了生成，请调整学习问题后重试".into()),
        Some("tool_calls" | "function_call") => {
            Err("模型返回了工具调用，未生成完整教材，请更换兼容 Chat Completions 的模型".into())
        }
        _ => Ok(()),
    }
}
fn context_limit(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body).to_lowercase();
    [
        "context_length_exceeded",
        "maximum context length",
        "context window exceeded",
        "input is too long",
        "prompt is too long",
        "context length exceeds",
        "上下文长度超限",
    ]
    .iter()
    .any(|marker| text.contains(marker))
}

// Only inspect a bounded prefix. Never send provider error bodies to the UI.
pub(crate) async fn rejected_context(response: &mut reqwest::Response) -> bool {
    if response.status().as_u16() == 413 {
        return true;
    }
    if !matches!(response.status().as_u16(), 400 | 422) {
        return false;
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut prefix = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            prefix.extend_from_slice(&chunk[..chunk.len().min(8192 - prefix.len())]);
            if prefix.len() == 8192 {
                break;
            }
        }
        context_limit(&prefix)
    })
    .await
    .unwrap_or(false)
}

#[test]
fn distinguishes_prompt_overflow_from_auth_and_format_errors() {
    assert!(context_limit(b"maximum context length is 4096"));
    assert!(context_limit(b"context_length_exceeded"));
    assert!(!context_limit(b"unsupported stream parameter"));
    assert!(!context_limit(b"invalid api key"));
}

fn completion_http_error(status: u16) -> String {
    let reason = match status {
        401 | 403 => "认证失败或无访问权限，请检查 API Key 和模型权限",
        429 => "请求限流或额度不足，请稍后重试并检查服务额度",
        500..=599 => "模型服务暂时不可用，请稍后重试",
        _ => "请求被拒绝，请检查模型 ID、Base URL 和接口兼容性",
    };
    format!("模型服务返回 HTTP {status}：{reason}")
}
pub async fn complete_with_progress(
    model: &Model,
    api_key: &str,
    messages: serde_json::Value,
    seconds: u64,
    on_progress: impl FnMut(&str) + Send,
) -> Result<String, String> {
    stream_completion(model, api_key, messages, Some(seconds), on_progress)
        .await
        .map_err(|error| error.message())
}

#[derive(Debug)]
pub(crate) enum StreamError {
    Timeout(String),
    Transient(String),
    Context(String),
    Capacity(String),
    Permanent(String),
}
impl StreamError {
    pub(crate) fn message(self) -> String {
        match self {
            Self::Timeout(s)
            | Self::Context(s)
            | Self::Capacity(s)
            | Self::Transient(s)
            | Self::Permanent(s) => s,
        }
    }
}
impl From<String> for StreamError {
    fn from(message: String) -> Self {
        if message.starts_with("模型达到输出长度上限") || message.starts_with("模型输出过大")
        {
            Self::Capacity(message)
        } else {
            Self::Permanent(message)
        }
    }
}
impl From<&str> for StreamError {
    fn from(message: &str) -> Self {
        Self::Permanent(message.into())
    }
}

pub(crate) async fn stream_completion(
    model: &Model,
    api_key: &str,
    messages: serde_json::Value,
    total: Option<u64>,
    mut on_progress: impl FnMut(&str) + Send,
) -> Result<String, StreamError> {
    use StreamError::{Timeout, Transient};
    let model = normalize(model.clone())?;
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(MODEL_CONNECT_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(seconds) = total {
        builder = builder.timeout(Duration::from_secs(seconds));
    }
    let client = builder.build().map_err(|e| e.to_string())?;
    let idle = Duration::from_secs(
        total
            .unwrap_or(MODEL_IDLE_TIMEOUT_SECS)
            .min(MODEL_IDLE_TIMEOUT_SECS),
    );
    let first = if total.is_some() {
        idle
    } else {
        Duration::from_secs(180)
    };
    // 快读由调用方按组重试，避免两层重试叠加。
    let mut retry = total.is_some();
    let mut streaming_requested = true;
    let mut deadline;
    let mut response = loop {
        let mut request = client
            .post(format!("{}/chat/completions", model.base_url))
            .json(&serde_json::json!({"model":model.model,"messages":messages,"stream":streaming_requested}));
        if !api_key.is_empty() {
            request = request.bearer_auth(api_key);
        }
        deadline = tokio::time::Instant::now() + first;
        let result = tokio::time::timeout_at(deadline, request.send()).await;
        match result {
            Ok(Ok(mut response)) => {
                if rejected_context(&mut response).await {
                    return Err(StreamError::Context("模型上下文超过传输预算".into()));
                }
                let status = response.status().as_u16();
                if [502, 503, 504].contains(&status) && retry {
                    retry = false;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
                // Older custom gateways can reject the stream parameter.
                if streaming_requested && [400, 422, 501].contains(&status) {
                    streaming_requested = false;
                    continue;
                }
                if !response.status().is_success() {
                    let message = completion_http_error(status);
                    return Err(match status {
                        408 | 504 => Timeout(message),
                        429 | 500 | 502 | 503 => Transient(message),
                        _ => message.into(),
                    });
                }
                break response;
            }
            Ok(Err(e)) if e.is_connect() && retry => {
                retry = false;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            Ok(Err(e)) if e.is_timeout() => {
                return Err(Timeout("等待模型响应超时，请重试或更换模型".into()));
            }
            Ok(Err(_)) => return Err(Transient("无法连接模型服务，请检查 Base URL 和网络".into())),
            Err(_) => return Err(Timeout(format!("模型在 {} 秒内未响应", first.as_secs()))),
        }
    };
    let streaming = response
        .headers()
        .get("content-type")
        .and_then(|s| s.to_str().ok())
        .is_some_and(|s| s.contains("text/event-stream"));
    if !streaming {
        if let Some(seconds) = total {
            deadline = tokio::time::Instant::now() + Duration::from_secs(seconds);
        }
        let value: serde_json::Value = tokio::time::timeout_at(deadline, response.json())
            .await
            .map_err(|_| Timeout("等待模型完整响应超时".into()))?
            .map_err(|e| {
                if e.is_timeout() {
                    Timeout("模型生成超时".into())
                } else {
                    Transient("模型响应读取失败或未返回有效 JSON，请重试".into())
                }
            })?;
        check_finish_reason(&value)?;
        let text = value["choices"][0]["message"]["content"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(String::from)
            .ok_or_else(|| "模型未返回有效内容，请确认接口兼容 Chat Completions".to_string())?;
        on_progress(&text);
        return Ok(text);
    }
    let mut stream = CompletionStream::default();
    let mut reported = 0;
    loop {
        if total.is_some() {
            deadline = tokio::time::Instant::now() + idle;
        }
        let chunk = tokio::time::timeout_at(deadline, response.chunk())
            .await
            .map_err(|_| {
                Timeout(if stream.outputs == 0 {
                    format!("模型在 {} 秒内未返回首段内容", first.as_secs())
                } else {
                    format!("模型连续 {} 秒未输出", idle.as_secs())
                })
            })?
            .map_err(|e| {
                if e.is_timeout() {
                    Timeout("模型生成超时，请重试".into())
                } else {
                    Transient("模型连接中断，未收到完整材料，请重试".into())
                }
            })?;
        let Some(chunk) = chunk else {
            break;
        };
        let previous = stream.outputs;
        stream.feed(&chunk)?;
        if stream.outputs != previous {
            deadline = tokio::time::Instant::now() + idle;
        }
        let count = stream.text.chars().count();
        if count >= reported + 200 || (reported == 0 && count > 0) {
            on_progress(&stream.text);
            reported = count;
        }
        if stream.done {
            break;
        }
    }
    let text = stream.finish().map_err(|message| {
        if message.starts_with("模型连接中断") {
            Transient(message)
        } else {
            message.into()
        }
    })?;
    on_progress(&text);
    Ok(text)
}
