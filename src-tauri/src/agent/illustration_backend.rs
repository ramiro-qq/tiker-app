//! Optional raster service. Text-model credentials are never reused for image requests.
use base64::Engine;
use std::{path::Path, time::Duration};

#[derive(Clone)]
pub(super) struct ImageBackend {
    pub(super) base_url: String,
    pub(super) model: String,
    pub(super) api_key: String,
}
impl ImageBackend {
    pub(super) fn configured() -> Result<Option<Self>, String> {
        let base_url = std::env::var("TIKER_IMAGE_BASE_URL").unwrap_or_default();
        let model = std::env::var("TIKER_IMAGE_MODEL").unwrap_or_default();
        let api_key = std::env::var("TIKER_IMAGE_API_KEY").unwrap_or_default();
        if [&base_url, &model, &api_key]
            .iter()
            .all(|s| s.trim().is_empty())
        {
            return Ok(None);
        }
        if base_url.trim().is_empty() || model.trim().is_empty() || api_key.trim().is_empty() {
            return Err("生图服务配置不完整，需要 Base URL、模型 ID 和 API Key".into());
        }
        let normalized = crate::models::normalize(crate::models::Model {
            id: "illustration".into(),
            name: "Illustration".into(),
            provider: "custom".into(),
            base_url,
            model,
            configured: true,
            status: "untested".into(),
        })
        .map_err(|_| "生图服务地址或模型 ID 无效")?;
        Ok(Some(Self {
            base_url: normalized.base_url,
            model: normalized.model,
            api_key,
        }))
    }
    pub(super) async fn generate(&self, prompt_file: &Path) -> Result<Vec<u8>, String> {
        let prompt =
            std::fs::read_to_string(prompt_file).map_err(|_| "无法读取已保存的生图提示词")?;
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(180))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法创建生图连接")?;
        let mut response = client.post(format!("{}/images/generations", self.base_url))
            .bearer_auth(&self.api_key)
            .json(&serde_json::json!({"model":self.model,"prompt":prompt,"n":1,"size":"1536x864","output_format":"png"}))
            .send().await.map_err(|_| "生图服务连接失败或超时")?;
        if !response.status().is_success() {
            return Err(format!(
                "生图服务返回 HTTP {}，请检查配置、额度及接口兼容性",
                response.status().as_u16()
            ));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "生图响应读取失败")? {
            if body.len() + chunk.len() > 15 * 1024 * 1024 {
                return Err("生图响应过大".into());
            }
            body.extend_from_slice(&chunk);
        }
        let value: serde_json::Value =
            serde_json::from_slice(&body).map_err(|_| "生图服务未返回有效 JSON")?;
        let encoded = value["data"][0]["b64_json"]
            .as_str()
            .ok_or("生图服务未返回内嵌图片数据")?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "图片编码无效")?;
        super::illustrations::raster_data_uri(&bytes)?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("生图服务未按要求返回 PNG 图片".into());
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    #[tokio::test]
    async fn real_transport_uses_saved_prompt_and_rejects_non_images_without_leaking_errors() {
        for (body, expected) in [
            (
                serde_json::json!({"data":[{"b64_json":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="}]}),
                true,
            ),
            (
                serde_json::json!({"data":[{"url":"https://untrusted.test/image.png"}]}),
                false,
            ),
            (
                serde_json::json!({"data":[{"b64_json":"PHN2Zz4="}],"error":"private-key"}),
                false,
            ),
        ] {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = server.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = server.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buf = [0; 8192];
                loop {
                    let size = socket.read(&mut buf).unwrap();
                    if size == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..size]);
                    if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length: usize = headers
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|s| s.trim().parse().unwrap())
                            })
                            .unwrap();
                        if request.len() >= end + 4 + length {
                            let payload: serde_json::Value =
                                serde_json::from_slice(&request[end + 4..]).unwrap();
                            assert!(headers.starts_with("POST /v1/images/generations"));
                            assert_eq!(payload["prompt"], "saved final prompt");
                            assert_eq!(payload["model"], "test-image-model");
                            assert_eq!(payload["output_format"], "png");
                            break;
                        }
                    }
                }
                let body = body.to_string();
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            });
            let prompt =
                std::env::temp_dir().join(format!("tiker-image-{}.md", uuid::Uuid::new_v4()));
            std::fs::write(&prompt, "saved final prompt").unwrap();
            let backend = ImageBackend {
                base_url: format!("http://{address}/v1"),
                model: "test-image-model".into(),
                api_key: "private-key".into(),
            };
            let result = backend.generate(&prompt).await;
            assert_eq!(result.is_ok(), expected);
            if let Err(error) = result {
                assert!(!error.contains("private-key"));
            }
            std::fs::remove_file(prompt).unwrap();
            server.join().unwrap();
        }
    }
}
