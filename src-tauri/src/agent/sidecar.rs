// One sidecar per reading turn, sharing the SDK across planning, reduction and writing.
// Rust retains credentials and the original streaming/retry semantics.
use super::completion::{self, StreamError};
use crate::{
    agent::protocol::{frame, read_frame, spawn_runtime, write_frame},
    models::Model,
};
use serde_json::{Value, json};
use tokio::{
    io::BufReader,
    process::{Child, ChildStdin, ChildStdout},
    sync::Mutex,
};

pub struct ReadingTurn {
    preferences: Value,
    model: Model,
    key: String,
    process: Mutex<(ChildStdin, BufReader<ChildStdout>, Child)>,
}
impl ReadingTurn {
    pub fn start(
        app: &tauri::AppHandle,
        model: Model,
        key: String,
        preferences: Value,
    ) -> Result<Self, String> {
        let process = spawn_runtime(app)?;
        Ok(Self {
            preferences,
            model,
            key,
            process: Mutex::new(process),
        })
    }
    pub async fn plan(&self, messages: Value) -> Result<String, String> {
        self.run(messages, "plan", |_| {})
            .await
            .map_err(StreamError::message)
    }
    pub async fn run(
        &self,
        messages: Value,
        stage: &str,
        progress: impl FnMut(&str) + Send,
    ) -> Result<String, StreamError> {
        let mut process = self.process.lock().await;
        let (stdin, stdout, _) = &mut *process;
        let id = uuid::Uuid::new_v4().to_string();
        write_frame(stdin,&json!({"jsonrpc":"2.0","id":id,"method":"quick-read","params":{"modelId":self.model.id,"messages":messages,"stage":stage,"preferences":self.preferences}})).await?;
        let call = frame(&read_frame(stdout).await?)?;
        if call["method"] != "host.model"
            || call["params"]["modelId"] != self.model.id
            || call["params"].get("tools").is_some()
        {
            return Err("快读模型请求无效".into());
        }
        let prompt = call["params"]["messages"].clone();
        let result = if stage == "plan" {
            completion::complete_with_timeout(&self.model, &self.key, prompt, 30)
                .await
                .map_err(StreamError::from)
        } else {
            completion::stream_completion(&self.model, &self.key, prompt, None, progress).await
        };
        let result = result.and_then(|content| {
            if json!(&content).to_string().len() > super::protocol::MAX_FRAME - 4096 {
                return Err(StreamError::Capacity("快读输出超过传输预算".into()));
            }
            Ok(content)
        });
        let reply = match &result {
            Ok(content) => json!({"result":{"content":content}}),
            Err(_) => json!({"error":{"message":"模型生成中断"}}),
        };
        let mut reply = reply;
        reply["jsonrpc"] = json!("2.0");
        reply["id"] = call["id"].clone();
        write_frame(stdin, &reply).await?;
        let output = frame(&read_frame(stdout).await?)?;
        result?;
        if output["id"] != id {
            return Err("快读响应不匹配".into());
        }
        output["result"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| StreamError::from("快读生成失败"))
    }
}
