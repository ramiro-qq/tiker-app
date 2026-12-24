//! Fixed-capability NDJSON sidecar supervisor. Credentials never cross the process boundary.
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};
use tauri::{Manager, ipc::Channel};
use tauri_plugin_dialog::DialogExt;
use tokio::{sync::watch, task::JoinSet};
mod model_bridge;
mod sources;
use crate::agent::protocol::{MAX_FRAME, frame, read_frame, spawn_runtime, write_frame};
#[cfg(test)]
use model_bridge::model_body;
#[derive(Default)]
pub struct ExploreState {
    active: Mutex<HashMap<String, Active>>,
    imports: Mutex<HashSet<PathBuf>>,
    early_cancelled: Mutex<VecDeque<String>>,
}
struct Active {
    session: String,
    cancel: watch::Sender<bool>,
}
struct Lease {
    app: tauri::AppHandle,
    id: String,
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut runs) = self.app.state::<ExploreState>().active.lock() {
            runs.remove(&self.id);
        }
    }
}
fn inject_roots(mut params: Value, app_data: PathBuf, library: PathBuf) -> Result<Value, String> {
    let object = params.as_object_mut().ok_or("探知参数必须为对象")?;
    object.insert("appDataRoot".into(), json!(app_data));
    object.insert("libraryRoot".into(), json!(library));
    object.remove("requirements");
    Ok(params)
}
fn roots(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let storage = crate::content_store::directory(app)?;
    let library = storage
        .parent()
        .ok_or("资料库路径无效")?
        .canonicalize()
        .map_err(|_| "资料库不存在")?;
    Ok((
        app.path().app_data_dir().map_err(|_| "应用目录不可用")?,
        library,
    ))
}
fn acquire(
    app: &tauri::AppHandle,
    id: &str,
    session: &str,
) -> Result<(Lease, watch::Receiver<bool>), String> {
    if id.is_empty() || id.len() > 128 {
        return Err("探知请求 ID 无效".into());
    }
    let state = app.state::<ExploreState>();
    let mut runs = state.active.lock().map_err(|_| "探知运行锁不可用")?;
    if runs.contains_key(id) || runs.len() >= 2 || runs.values().any(|r| r.session == session) {
        return Err("探知任务正在运行，请等待或停止当前任务".into());
    }
    let mut early = state
        .early_cancelled
        .lock()
        .map_err(|_| "探知取消锁不可用")?;
    if let Some(index) = early.iter().position(|item| item == id) {
        early.remove(index);
        return Err("探知已停止".into());
    }
    let (tx, rx) = watch::channel(false);
    runs.insert(
        id.into(),
        Active {
            session: session.into(),
            cancel: tx,
        },
    );
    Ok((
        Lease {
            app: app.clone(),
            id: id.into(),
        },
        rx,
    ))
}
#[tauri::command]
pub async fn explore_run(
    app: tauri::AppHandle,
    input: Value,
    request_id: String,
    on_progress: Channel<Value>,
) -> Result<Value, String> {
    let session = input["sessionId"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("缺少探知会话 ID")?
        .to_owned();
    execute(app, "run", input, request_id, session, Some(on_progress)).await
}
#[tauri::command]
pub fn explore_cancel(app: tauri::AppHandle, request_id: String) -> Result<(), String> {
    let state = app.state::<ExploreState>();
    let runs = state.active.lock().map_err(|_| "探知运行锁不可用")?;
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("探知请求 ID 无效".into());
    }
    if let Some(run) = runs.get(&request_id) {
        let _ = run.cancel.send(true);
    } else {
        let mut early = state
            .early_cancelled
            .lock()
            .map_err(|_| "探知取消锁不可用")?;
        if !early.contains(&request_id) {
            early.push_back(request_id);
            if early.len() > 64 {
                early.pop_front();
            }
        }
    }
    Ok(())
}
#[tauri::command]
pub async fn explore_pick_skill(
    app: tauri::AppHandle,
    directory: bool,
) -> Result<Option<String>, String> {
    let picker = app.dialog().file();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        if directory {
            picker.blocking_pick_folder()
        } else {
            picker
                .add_filter("Skill", &["zip", "md"])
                .blocking_pick_file()
        }
    })
    .await
    .map_err(|_| "文件选择失败")?;
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|_| "请选择本地 Skill 文件")?
        .canonicalize()
        .map_err(|_| "Skill 路径不存在")?;
    app.state::<ExploreState>()
        .imports
        .lock()
        .map_err(|_| "导入锁不可用")?
        .insert(path.clone());
    Ok(Some(path.to_string_lossy().into_owned()))
}
#[tauri::command]
pub async fn explore_config(
    app: tauri::AppHandle,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let payload = payload.unwrap_or_else(|| json!({}));
    if action == "skill.import" {
        let path = PathBuf::from(payload["path"].as_str().ok_or("请选择 Skill 文件")?)
            .canonicalize()
            .map_err(|_| "Skill 路径不存在")?;
        if !app
            .state::<ExploreState>()
            .imports
            .lock()
            .map_err(|_| "导入锁不可用")?
            .remove(&path)
        {
            return Err("请使用系统文件选择器选择 Skill".into());
        }
    }
    execute(
        app,
        "config",
        json!({"action":action,"payload":payload}),
        uuid::Uuid::new_v4().to_string(),
        "@config".into(),
        None,
    )
    .await
}
async fn execute(
    app: tauri::AppHandle,
    method: &str,
    params: Value,
    id: String,
    session: String,
    progress: Option<Channel<Value>>,
) -> Result<Value, String> {
    let (_lease, mut cancelled) = acquire(&app, &id, &session)?;
    let (app_data, library) = roots(&app)?;
    let expected = params["expectedLibraryId"].as_str().map(str::to_owned);
    if let Some(expected) = &expected {
        if crate::conversations::library_id(&library.join(".tiker"))? != *expected {
            return Err("资料库已切换，请重新运行探知".into());
        }
    }
    let model_id = params["modelId"].as_str().map(str::to_owned);
    let topic = params["topic"].as_str().unwrap_or("").to_owned();
    let params = inject_roots(params, app_data, library.clone())?;
    let (mut stdin, mut stdout, mut child) = spawn_runtime(&app)?;
    write_frame(
        &mut stdin,
        &json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
    )
    .await?;
    let method_is_run = method == "run";
    let binding = model_id
        .clone()
        .or_else(|| params["payload"]["modelId"].as_str().map(str::to_owned));
    let continuation = std::sync::Arc::new(std::sync::Mutex::new(
        model_bridge::Continuation::default(),
    ));
    let operation = async {
        let mut tasks = JoinSet::new();
        let mut calls = 0usize;
        let mut seen = HashSet::new();
        loop {
            tokio::select! {
             line=read_frame(&mut stdout)=> {
              let message=frame(&line?)?;
              if let Some(method)=message["method"].as_str() {
               if method=="progress" {
                if roots(&app)?.1!=library {return Err("资料库已切换，探知任务已停止".into());}
                if let Some(channel)=&progress {channel.send(message["params"].clone()).map_err(|_|"探知界面已关闭")?;} continue;
               }
               calls+=1;
               if calls>256 || tasks.len()>=8 {return Err("探知宿主调用预算耗尽".into());}
               let call_id=message.get("id").cloned().ok_or("宿主调用缺少 ID")?;
               if !seen.insert(call_id.to_string()) {return Err("宿主调用 ID 重复".into());}
               let app=app.clone(); let method=method.to_owned(); let params=message["params"].clone();
               if method=="host.model" && params["modelId"].as_str()!=binding.as_deref(){return Err("模型与当前任务不匹配".into())}
               let continuation=continuation.clone(); let channel=progress.clone();
               tasks.spawn(async move {
                  let result=if method=="host.model" {
                     let batch=params["writingBatch"].as_str();
                     let report=|state:&str,detail:String|if let Some(channel)=&channel{
                         if let Some(range)=batch {
                             if state=="running" {
                                 let _=channel.send(json!({"id":"study:write","label":"正在编写学习文档","state":state,"detail":format!("{range} · {detail}")}));
                             }
                         } else {
                             let _=channel.send(json!({"id":call_id,"label":"模型响应","state":state,"detail":detail}));
                         }
                     };
                     let started=std::time::Instant::now();
                     if batch.is_none(){ report("running","等待首包".into()); }
                     let result=tokio::time::timeout(Duration::from_secs(if batch.is_some(){3600}else{900}),model_bridge::invoke(&app,&params,&continuation,|detail|report("running",detail))).await.unwrap_or_else(|_|Err("模型请求超过时间上限，请重试或切换模型".into()));
                     report(if result.is_ok(){"done"}else{"warning"},format!("{} · 耗时 {} 秒",result.as_ref().err().map(String::as_str).unwrap_or("已收到模型结果"),started.elapsed().as_secs()));
                     result
                  }else{sources::call(&method,&params).await};
                  (call_id,result)
               });
              } else if message["id"]==id {
               if message.get("error").is_some() {return Err(message["error"]["message"].as_str().unwrap_or("探知运行失败").to_owned());}
               if roots(&app)?.1!=library {return Err("资料库已切换，探知任务已停止".into());}
               let mut result=message["result"].clone();
               if method_is_run && result["status"]=="ready" && result["document"]!=true {
                if let Some(files)=result["files"].as_array_mut() {for file in files {
                 if let Ok(mut material)=serde_json::from_value::<crate::agent::contracts::Material>(file.clone()) {
                  let activity=uuid::Uuid::new_v4().to_string();
                  if let Some(channel)=&progress { let _=channel.send(json!({"id":activity,"label":"处理正文配图","state":"running","detail":material.title})); }
                  let options=crate::agent::contracts::LearningOptions{model_id:model_id.clone(),..Default::default()};
                  crate::agent::illustrations::illustrate(&app,&topic,&mut material,&options).await;
                  if let Some(channel)=&progress { let _=channel.send(json!({"id":activity,"label":"处理正文配图","state":"done","detail":material.title})); }
                  *file=serde_json::to_value(material).map_err(|_|"材料编码失败")?;
                 }
                }}
               }
               if roots(&app)?.1!=library {return Err("资料库已切换，探知任务已停止".into());}
               return Ok(result);
              } else {return Err("探知响应 ID 不匹配".into());}
             },
             completed=tasks.join_next(),if !tasks.is_empty()=> {
              let (call_id,result)=completed.ok_or("宿主调用丢失")?.map_err(|_|"宿主调用中断")?;
              let response=match result {Ok(value)=>json!({"jsonrpc":"2.0","id":call_id,"result":value}),Err(error)=>json!({"jsonrpc":"2.0","id":call_id,"error":{"code":-32000,"message":error}})};
              write_frame(&mut stdin,&response).await?;
             }
            }
        }
    };
    let result = tokio::select! {
     result=operation=>result,
     _=cancelled.changed()=>Err("探知已停止".into()),
     _=tokio::time::sleep(Duration::from_secs(3900))=>Err("探知运行超过 65 分钟，请继续执行或缩小范围".into())
    };
    let _ = child.kill().await;
    let _ = child.wait().await;
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protocol_rejects_oversized_invalid_and_unregistered_requests() {
        assert!(frame(&vec![b' '; MAX_FRAME + 1]).is_err());
        assert!(frame(br#"{"jsonrpc":"2.0","id":1,"method":"shell"}"#).is_err());
        assert!(frame(br#"{"jsonrpc":"1.0","id":1,"method":"host.fetch"}"#).is_err());
        assert!(frame(br#"{"jsonrpc":"2.0","id":1,"method":"host.fetch","params":{"url":"https://example.com"}}"#).is_ok());
    }
    #[test]
    fn model_preserves_tools_and_tool_message_ids_without_forwarding_extra_fields() {
        let params = json!({"messages":[{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"read","arguments":"{}"}}]},{"role":"tool","tool_call_id":"c1","content":"body"}],"tools":[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}],"apiKey":"must not forward","stream":false});
        let body = model_body(&params, "real-model").unwrap();
        assert_eq!(body["messages"], params["messages"]);
        assert_eq!(body["tools"], params["tools"]);
        assert_eq!(body["model"], "real-model");
        assert!(body.get("apiKey").is_none());
        assert!(model_body(&json!({"messages":[{"role":"admin","content":"x"}]}), "x").is_err());
    }
    #[test]
    fn injected_paths_override_untrusted_frontend_roots_and_drop_legacy_requirements() {
        let value=inject_roots(json!({"appDataRoot":"/evil","libraryRoot":"/other","requirements":"old","text":"learn"}),PathBuf::from("/app"),PathBuf::from("/library")).unwrap();
        assert_eq!(value["appDataRoot"], "/app");
        assert_eq!(value["libraryRoot"], "/library");
        assert!(value.get("requirements").is_none());
    }
    #[tokio::test]
    async fn bounded_reader_rejects_long_unterminated_frames_and_accepts_utf8() {
        use tokio::io::BufReader;
        let input = vec![b'x'; MAX_FRAME + 1];
        let mut reader = BufReader::new(input.as_slice());
        assert!(read_frame(&mut reader).await.unwrap_err().contains("1 MiB"));
        let input =
            "{\"jsonrpc\":\"2.0\",\"method\":\"progress\",\"params\":{\"detail\":\"学习\"}}\n";
        let mut reader = BufReader::new(input.as_bytes());
        let message = frame(&read_frame(&mut reader).await.unwrap()).unwrap();
        assert_eq!(message["params"]["detail"], "学习");
    }
}
