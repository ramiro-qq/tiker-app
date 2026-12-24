use super::MAX_FRAME;
use crate::models;
use serde_json::{Value, json};
use std::time::Duration;
pub(super) fn model_body(params: &Value, model: &str) -> Result<Value, String> {
    let messages = params["messages"]
        .as_array()
        .filter(|m| !m.is_empty() && m.len() <= 256)
        .ok_or("模型消息列表无效")?;
    for message in messages {
        if !matches!(
            message["role"].as_str(),
            Some("system" | "user" | "assistant" | "tool")
        ) {
            return Err("模型消息角色无效".into());
        }
        if message["role"] == "tool" && message["tool_call_id"].as_str().is_none() {
            return Err("工具消息缺少调用 ID".into());
        }
        if !(message["content"].is_string()
            || message["content"].is_array()
            || (message["role"] == "assistant" && message["tool_calls"].is_array()))
        {
            return Err("模型消息正文无效".into());
        }
    }
    let mut body = json!({"model":model,"messages":messages,"stream":params["stream"].as_bool().unwrap_or(false)});
    if let Some(tools) = params.get("tools") {
        if !tools.is_array() {
            return Err("模型工具列表无效".into());
        }
        body["tools"] = tools.clone();
    }
    if let Some(schema) = params.get("responseSchema") {
        body["response_format"] = json!({"type":"json_schema","json_schema":{"name":"explore_result","strict":true,"schema":schema}});
    }
    if serde_json::to_vec(&body)
        .map_err(|_| "模型消息编码失败")?
        .len()
        > MAX_FRAME
    {
        return Err("模型上下文超过传输预算".into());
    }
    Ok(body)
}
fn normalized(value: &Value) -> Result<Value, String> {
    let choice = &value["choices"][0];
    match choice["finish_reason"].as_str() {
        Some("length") => return Err("模型达到输出长度上限".into()),
        Some("content_filter") => {
            return Err("模型输出未完成，探知已停止当前节点".into());
        }
        _ => {}
    }
    let message = &choice["message"];
    let calls=message["tool_calls"].as_array().map(|calls|calls.iter().map(|call|{
  let args:Value=serde_json::from_str(call["function"]["arguments"].as_str().ok_or("工具参数无效")?).map_err(|_|"模型返回的工具参数不是 JSON")?;
  Ok(json!({"id":call["id"].as_str().ok_or("工具调用缺少 ID")?,"name":call["function"]["name"].as_str().ok_or("工具调用缺少名称")?,"args":args}))
 }).collect::<Result<Vec<_>,String>>()).transpose()?.unwrap_or_default();
    let content = message["content"].as_str().unwrap_or("");
    if content.is_empty() && calls.is_empty() {
        return Err("模型未返回正文或工具调用".into());
    }
    let result = json!({"content":content,"toolCalls":calls,"usage":value["usage"],"finishReason":choice["finish_reason"]});
    // Reserve room for the JSON-RPC envelope, including escaped content.
    if result.to_string().len() > MAX_FRAME - 4096 {
        return Err("模型输出超过传输预算".into());
    }
    Ok(result)
}
// Provider-specific continuation data never crosses IPC or enters activity history.
#[derive(Default)]
pub(super) struct Continuation {
    endpoint: Option<models::Model>,
    private: std::collections::HashMap<String, String>,
}
impl Continuation {
    fn prepare(&mut self, body: &mut Value) -> Result<(), String> {
        let mut continuing = false;
        for item in body["messages"].as_array_mut().ok_or("模型消息无效")? {
            if let Some(id) = item["tool_calls"][0]["id"].as_str() {
                continuing = true;
                if let Some(text) = self.private.get(id) {
                    item["reasoning_content"] = json!(text);
                }
            }
        }
        if !continuing {
            self.private.clear();
        }
        Ok(())
    }
    fn accept(&mut self, response: &Value, private: Option<&str>) {
        if let (Some(id), Some(text)) = (response["toolCalls"][0]["id"].as_str(), private) {
            self.private.insert(id.to_owned(), text.to_owned());
        } else if response["toolCalls"][0].is_null() {
            self.private.clear();
        }
    }
}

// Decode only markdown fields from an unfinished JSON response. A split escape
// or surrogate pair is left for the next update. Never expose reasoning or refs.
fn writing_progress(content: &str) -> String {
    let mut count = 0;
    let mut last = String::new();
    let mut rest = content;
    while let Some((_, after)) = rest.split_once("\"markdown\"") {
        rest = after;
        let Some(value) = after
            .trim_start()
            .strip_prefix(':')
            .and_then(|v| v.trim_start().strip_prefix('"'))
        else {
            continue;
        };
        let mut escaped = false;
        let end = value.find(|c| {
            if escaped {
                escaped = false;
                return false;
            }
            if c == '\\' {
                escaped = true;
            }
            c == '"'
        });
        let mut raw = &value[..end.unwrap_or(value.len())];
        for _ in 0..=12 {
            if let Ok(text) = serde_json::from_str::<String>(&format!("\"{raw}\"")) {
                count += text.chars().count();
                if !text.trim().is_empty() {
                    last = text;
                }
                break;
            }
            if end.is_some() || raw.is_empty() {
                break;
            }
            raw = &raw[..raw.char_indices().next_back().unwrap().0];
        }
        let Some(end) = end else { break };
        rest = &value[end + 1..];
    }
    if last.is_empty() {
        return "正在整理本节内容".into();
    }
    let start = last.char_indices().rev().nth(79).map_or(0, |(i, _)| i);
    let preview = last[start..]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let prefix = if start > 0 { "…" } else { "" };
    format!("本批已写 {count} 字符\n草稿片段  {prefix}{preview}")
}

pub(super) async fn invoke(
    app: &tauri::AppHandle,
    params: &Value,
    context: &std::sync::Mutex<Continuation>,
    progress: impl Fn(String),
) -> Result<Value, String> {
    let id = params["modelId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("请选择自定义模型")?;
    let (model, key) = models::resolve(app, Some(id))?.ok_or("请选择自定义模型")?;
    if model.provider != "custom" || !model.configured || model.status == "unavailable" {
        return Err("探知仅支持设置中可用的自定义模型".into());
    }
    let model = models::normalize(model)?;
    let writing = params["writingBatch"].is_string();
    let mut body = model_body(params, &model.model)?;
    {
        let mut context = context.lock().map_err(|_| "模型状态不可用")?;
        if context.endpoint.get_or_insert_with(|| model.clone()) != &model {
            return Err("模型配置已变更，请重新提交".into());
        }
        context.prepare(&mut body)?;
    }
    if serde_json::to_vec(&body)
        .map_err(|_| "模型消息编码失败")?
        .len()
        > MAX_FRAME
    {
        return Err("模型上下文超出预算".into());
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "模型连接初始化失败")?;
    let started = tokio::time::Instant::now();
    let idle = Duration::from_secs(180);
    let mut deadline = started + idle;
    let mut response = loop {
        let mut response = tokio::time::timeout_at(
            deadline,
            client
                .post(format!("{}/chat/completions", model.base_url))
                .bearer_auth(&key)
                .json(&body)
                .send(),
        )
        .await
        .map_err(|_| "模型首包超时（180 秒）")?
        .map_err(|e| {
            if e.is_timeout() {
                "模型连接超时（30 秒）"
            } else {
                "模型连接失败，请检查网络和模型地址"
            }
        })?;
        if crate::agent::completion::rejected_context(&mut response).await {
            return Err("模型上下文超过传输预算".into());
        }
        if matches!(response.status().as_u16(), 400 | 422)
            && body["stream"] == true
            && body.get("tools").is_none()
        {
            body["stream"] = json!(false);
            progress(if writing {
                "当前服务会一次返回完整正文，正在等待生成".into()
            } else {
                "服务拒绝流式请求，尝试普通响应".into()
            });
            continue;
        }
        break response;
    };
    if !response.status().is_success() {
        return Err(format!(
            "模型服务返回 HTTP {}，请检查权限、额度与接口兼容性",
            response.status().as_u16()
        ));
    }
    let streaming = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream"));
    let mut bytes = Vec::new();
    let mut stream = Stream::default();
    let mut first = None;
    let mut last_report = started;
    while !stream.done {
        let before = stream.output_len() + bytes.len();
        let chunk = tokio::time::timeout_at(deadline, response.chunk())
            .await
            .map_err(|_| {
                if first.is_some() {
                    "模型输出停滞（180 秒）"
                } else {
                    "模型首包超时（180 秒）"
                }
            })?
            .map_err(|_| "模型连接中断")?;
        let Some(chunk) = chunk else { break };
        if streaming {
            stream.feed(&chunk)?;
        } else {
            bytes.extend_from_slice(&chunk);
            if bytes.len() > 4 * MAX_FRAME {
                return Err("模型输出超过传输预算".into());
            }
        }
        if stream.output_len() + bytes.len() > before {
            let now = tokio::time::Instant::now();
            deadline = now + idle;
            if first.is_none() || now.duration_since(last_report) >= Duration::from_secs(1) {
                let ms = first.get_or_insert(started.elapsed().as_millis());
                if writing {
                    progress(if streaming {
                        writing_progress(&stream.content)
                    } else {
                        "正在接收完整正文".into()
                    });
                } else {
                    progress(format!(
                        "首包 {ms} ms · 已接收 {} 字节",
                        stream.total + bytes.len()
                    ));
                }
                last_report = now;
            }
        }
    }
    if streaming {
        stream.feed(b"\n")?;
        let private = std::mem::take(&mut stream.private);
        let result = stream.finish()?;
        context
            .lock()
            .map_err(|_| "模型状态不可用")?
            .accept(&result, (!private.is_empty()).then_some(private.as_str()));
        return Ok(result);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "模型未返回有效 JSON")?;
    let result = normalized(&value)?;
    context.lock().map_err(|_| "模型状态不可用")?.accept(
        &result,
        value["choices"][0]["message"]["reasoning_content"].as_str(),
    );
    Ok(result)
}
#[derive(Default)]
struct Stream {
    private: String,
    pending: Vec<u8>,
    content: String,
    calls: std::collections::BTreeMap<usize, Value>,
    reason: Value,
    usage: Value,
    done: bool,
    total: usize,
    tool_bytes: usize,
    reasoning_bytes: usize,
}
impl Stream {
    fn output_len(&self) -> usize {
        self.content.len() + self.private.len() + self.tool_bytes + self.reasoning_bytes
    }
    fn feed(&mut self, chunk: &[u8]) -> Result<(), String> {
        self.total += chunk.len();
        // SSE repeats metadata for every delta. Bound wire traffic separately.
        if self.total > 32 * MAX_FRAME {
            return Err("模型输出超过传输预算".into());
        }
        self.pending.extend_from_slice(chunk);
        while let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
            if end > 4 * MAX_FRAME {
                return Err("模型输出超过传输预算".into());
            }
            let line = self.pending.drain(..=end).collect::<Vec<_>>();
            let line = std::str::from_utf8(&line)
                .map_err(|_| "模型流编码无效")?
                .trim();
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data == "[DONE]" {
                self.done = true;
                continue;
            }
            let value: Value = serde_json::from_str(data).map_err(|_| "模型流 JSON 无效")?;
            if value.get("error").is_some() {
                return Err("模型服务输出错误".into());
            }
            if value.get("usage").is_some() {
                self.usage = value["usage"].clone();
            }
            let choice = &value["choices"][0];
            if !choice["finish_reason"].is_null() {
                self.reason = choice["finish_reason"].clone();
            }
            let delta = &choice["delta"];
            if let Some(text) = delta["reasoning_content"].as_str() {
                self.private.push_str(text);
            }
            // Some compatible APIs use reasoning instead of reasoning_content.
            // Count activity without retaining or presenting the private text.
            if let Some(text) = delta["reasoning"].as_str() {
                self.reasoning_bytes += text.len();
            }
            if let Some(text) = delta["content"].as_str() {
                self.content.push_str(text);
            }
            if self.private.len() > 2 * MAX_FRAME || self.content.len() > MAX_FRAME {
                return Err("模型输出超过传输预算".into());
            }
            if let Some(calls) = delta["tool_calls"].as_array() {
                for call in calls {
                    let index = call["index"].as_u64().ok_or("模型工具分片缺少序号")? as usize;
                    if index >= 1024 {
                        return Err("模型工具分片序号超限".into());
                    }
                    let saved = self
                        .calls
                        .entry(index)
                        .or_insert_with(|| json!({"id":"","function":{"name":"","arguments":""}}));
                    for (key, value) in [
                        ("id", &call["id"]),
                        ("name", &call["function"]["name"]),
                        ("arguments", &call["function"]["arguments"]),
                    ] {
                        if let Some(part) = value.as_str() {
                            self.tool_bytes += part.len();
                            if self.tool_bytes + self.content.len() > MAX_FRAME {
                                return Err("模型输出超过传输预算".into());
                            }
                            let dest = if key == "id" {
                                &mut saved[key]
                            } else {
                                &mut saved["function"][key]
                            };
                            let mut combined = dest.as_str().unwrap_or("").to_owned();
                            combined.push_str(part);
                            *dest = json!(combined);
                        }
                    }
                }
            }
        }
        if self.pending.len() > 4 * MAX_FRAME {
            return Err("模型输出超过传输预算".into());
        }
        Ok(())
    }
    fn finish(mut self) -> Result<Value, String> {
        self.feed(b"\n")?;
        if !self.done {
            return Err("模型流未完成，已停止生成".into());
        }
        normalized(
            &json!({"choices":[{"message":{"content":self.content,"tool_calls":self.calls.into_values().collect::<Vec<_>>()},"finish_reason":self.reason}],"usage":self.usage}),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn writing_preview_decodes_partial_markdown_only() {
        let partial = r#"{"sections":[{"markdown":"你好","refs":[123]},{"markdown":"a\nb\uD83D\u"#;
        let detail = writing_progress(partial);
        assert!(
            detail.contains("5 字符") && detail.ends_with("a b"),
            "{detail}"
        );
        assert!(!detail.contains("refs"));
        assert_eq!(writing_progress(r#"{"sections":["#), "正在整理本节内容");
        let mut stream = Stream::default();
        stream.feed(b": heartbeat\n\n").unwrap();
        assert_eq!(stream.output_len(), 0);
        stream
            .feed(b"data: {\"choices\":[{\"delta\":{\"reasoning\":\"private\"}}]}\n\n")
            .unwrap();
        assert!(stream.output_len() > 0);
        assert!(!writing_progress(&stream.content).contains("private"));
    }
    #[test]
    fn repeated_sse_headers_do_not_consume_message_budget() {
        let mut stream = Stream::default();
        let line = format!(
            "data: {}\n\n",
            json!({"id":"x".repeat(256),"choices":[{"delta":{"content":"证"}}]})
        );
        for _ in 0..4096 {
            stream.feed(line.as_bytes()).unwrap();
        }
        assert!(stream.total > MAX_FRAME);
        stream.feed(b"data: [DONE]\n\n").unwrap();
        assert_eq!(stream.finish().unwrap()["content"], "证".repeat(4096));
        assert!(
            normalized(&json!({"choices":[{"message":{"content":"\n".repeat(MAX_FRAME/2)}}]}))
                .is_err()
        );
        let mut oversized = Stream::default();
        assert!(oversized.feed(&vec![b'x'; 4 * MAX_FRAME + 1]).is_err());
    }
    #[test]
    fn reasoning_is_replayed_only_in_the_bound_tool_exchange() {
        let mut context = Continuation::default();
        let value = json!({"choices":[{"message":{"reasoning_content":"private","tool_calls":[{"id":"c1","function":{"name":"read","arguments":"{}"}}]}}]});
        let output = normalized(&value).unwrap();
        assert!(!output.to_string().contains("private"));
        context.accept(&output, Some("private"));
        let mut body = json!({"messages":[{"role":"assistant","tool_calls":[{"id":"c1"}]}]});
        context.prepare(&mut body).unwrap();
        assert_eq!(body["messages"][0]["reasoning_content"], "private");
        context
            .prepare(&mut json!({"messages":[{"role":"user","content":"new"}]}))
            .unwrap();
        assert!(context.private.is_empty());
    }
    #[test]
    fn streamed_tools_preserve_split_arguments_and_reject_truncation() {
        let wire = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"url\\\":\"}}]}}]}\n\ndata: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"ok\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n";
        let mut stream = Stream::default();
        for byte in wire.as_bytes() {
            stream.feed(&[*byte]).unwrap();
        }
        let result = stream.finish().unwrap();
        assert_eq!(
            result["toolCalls"][0],
            json!({"id":"c1","name":"read","args":{"url":"ok"}})
        );
        let mut stream = Stream::default();
        stream
            .feed(b"data: {\"choices\":[{\"delta\":{\"content\":\"draft\"}}]}\n")
            .unwrap();
        assert!(stream.finish().is_err());
    }
}
