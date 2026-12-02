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
        Some("length" | "content_filter") => {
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
    Ok(
        json!({"content":content,"toolCalls":calls,"usage":value["usage"],"finishReason":choice["finish_reason"]}),
    )
}
pub(super) async fn invoke(app: &tauri::AppHandle, params: &Value) -> Result<Value, String> {
    let id = params["modelId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("请选择自定义模型")?;
    let (model, key) = models::resolve(app, Some(id))?.ok_or("请选择自定义模型")?;
    if model.provider != "custom" || model.status == "unavailable" {
        return Err("探知仅支持设置中可用的自定义模型".into());
    }
    let model = models::normalize(model)?;
    let body = model_body(params, &model.model)?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "模型连接初始化失败")?;
    let mut response = client
        .post(format!("{}/chat/completions", model.base_url))
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .map_err(|_| "模型连接失败或超时，请检查模型配置")?;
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
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(120), response.chunk())
            .await
            .map_err(|_| "模型输出等待超时")?
            .map_err(|_| "模型连接中断")?;
        let Some(chunk) = chunk else { break };
        if streaming {
            stream.feed(&chunk)?;
        } else {
            bytes.extend_from_slice(&chunk);
            if bytes.len() > MAX_FRAME {
                return Err("模型输出超过传输预算".into());
            }
        }
    }
    if streaming {
        return stream.finish();
    }
    normalized(&serde_json::from_slice(&bytes).map_err(|_| "模型未返回有效 JSON")?)
}
#[derive(Default)]
struct Stream {
    pending: Vec<u8>,
    content: String,
    calls: std::collections::BTreeMap<usize, Value>,
    reason: Value,
    usage: Value,
    done: bool,
    total: usize,
}
impl Stream {
    fn feed(&mut self, chunk: &[u8]) -> Result<(), String> {
        self.total += chunk.len();
        if self.total > MAX_FRAME {
            return Err("模型输出超过传输预算".into());
        }
        self.pending.extend_from_slice(chunk);
        while let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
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
            if let Some(text) = delta["content"].as_str() {
                self.content.push_str(text);
            }
            if let Some(calls) = delta["tool_calls"].as_array() {
                for call in calls {
                    let index = call["index"].as_u64().ok_or("模型工具分片缺少序号")? as usize;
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
