use super::{DIGEST_INSTRUCTIONS, Progress, SitePage};
use crate::{agent::completion::StreamError, agent::sidecar::ReadingTurn};
use serde_json::json;
use std::future::Future;

const BATCH_CHARS: usize = 28_000;
pub(super) const SINGLE_PASS_CHARS: usize = BATCH_CHARS;
const FINAL_CHARS: usize = 32_000;
const MAX_LEVELS: usize = 8;

/// 中间整理过程的流式回调：携带已累积的笔记前缀，每组笔记生成期间持续上报。
#[derive(Clone)]
pub(super) struct Think {
    progress: Progress,
    prefix: String,
}
impl Think {
    fn send(&self, partial: &str) {
        self.progress.thinking(&format!("{}{partial}", self.prefix));
    }
}

fn batches(blocks: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut groups = Vec::new();
    let mut current = String::new();
    let mut used = 0;
    for block in blocks {
        if used > 0 && used + block.chars().count() > BATCH_CHARS {
            groups.push(std::mem::take(&mut current));
            used = 0;
        }
        for ch in block.chars() {
            if used == BATCH_CHARS {
                groups.push(std::mem::take(&mut current));
                used = 0;
            }
            current.push(ch);
            used += 1;
        }
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

fn site_batches(pages: &[SitePage]) -> Vec<String> {
    batches(
        pages
            .iter()
            .map(|page| format!("### {}\nURL: {}\n{}\n", page.title, page.url, page.body)),
    )
}

pub(super) async fn prepare(
    title: &str,
    url: &str,
    pages: &[SitePage],
    progress: &Progress,
    agent: &ReadingTurn,
) -> Result<String, String> {
    if pages
        .iter()
        .map(|page| page.body.chars().count())
        .sum::<usize>()
        <= SINGLE_PASS_CHARS
    {
        let content = json!({
            "title": title,
            "url": url,
            "pages": pages.iter().map(|page| json!({"title": page.title, "url": page.url, "content": page.body})).collect::<Vec<_>>()
        }).to_string();
        if content.chars().count() <= FINAL_CHARS {
            return Ok(content);
        }
    }
    let instructions = format!(
        "{DIGEST_INSTRUCTIONS}\n输入也可能是前一层的页面笔记。合并重复要点，保留各组来源和关键信息，输出不超过 6000 字。"
    );
    reduce(
        title,
        url,
        pages,
        progress,
        |batch, think| {
            let instructions = instructions.as_str();
            async move {
                agent
                    .run(
                        json!([
                            {"role":"system","content":instructions},
                            {"role":"user","content":batch}
                        ]),
                        "digest",
                        |partial| think.send(partial),
                    )
                    .await
            }
        },
        true,
    )
    .await
}

/// 将一组页面的原文压成分组小结（纯 Markdown），供跨组续读时合并。
pub(super) async fn group_note(
    pages: &[SitePage],
    progress: &Progress,
    agent: &ReadingTurn,
) -> Result<String, String> {
    let instructions = format!(
        "{DIGEST_INSTRUCTIONS}\n输入也可能是前一层的页面笔记。合并重复要点，保留各组来源和关键信息，输出不超过 6000 字。"
    );
    reduce(
        "",
        "",
        pages,
        progress,
        |batch, think| {
            let instructions = instructions.as_str();
            async move {
                agent
                    .run(
                        json!([
                            {"role":"system","content":instructions},
                            {"role":"user","content":batch}
                        ]),
                        "digest",
                        |partial| think.send(partial),
                    )
                    .await
            }
        },
        false,
    )
    .await
}

pub(super) async fn write_note(
    agent: &ReadingTurn,
    instructions: &str,
    content: String,
    progress: &Progress,
) -> Result<String, String> {
    let mut write = |input: String, _: Think| {
        progress.send("write", "模型 · 生成快读笔记", "running", "");
        agent.run(
            json!([
                {"role":"system","content":instructions},
                {"role":"user","content":input}
            ]),
            "write",
            |partial| progress.response(partial),
        )
    };
    let mut summarize = |part: String, think: Think| {
        agent.run(json!([
            {"role":"system","content":format!("{DIGEST_INSTRUCTIONS}\n输入可能是分段原文或笔记，保留来源与关键事实，控制在 600 字以内。")},
            {"role":"user","content":part}
        ]), "digest", move |partial| think.send(partial))
    };
    write_with_recovery(content, progress, &mut write, &mut summarize).await
}

async fn write_with_recovery<W, WF, S, SF>(
    mut content: String,
    progress: &Progress,
    write: &mut W,
    summarize: &mut S,
) -> Result<String, String>
where
    W: FnMut(String, Think) -> WF,
    WF: Future<Output = Result<String, StreamError>>,
    S: FnMut(String, Think) -> SF,
    SF: Future<Output = Result<String, StreamError>>,
{
    for size in [4000, 2000] {
        let first = generate(content.clone(), None, progress, write).await;
        if !matches!(&first, Err(message) if message == "模型上下文超过传输预算") {
            return first;
        }
        progress.send("quick-read-retry", "分段压缩后继续生成", "running", "");
        let think = Think {
            progress: progress.clone(),
            prefix: String::new(),
        };
        let mut notes = String::new();
        let mut rest = content.as_str();
        while !rest.is_empty() {
            let end = rest.char_indices().nth(size).map_or(rest.len(), |(i, _)| i);
            let (part, remaining) = rest.split_at(end);
            let note = generate(part.to_owned(), Some(think.clone()), progress, summarize).await?;
            if note.trim().is_empty() {
                return Err("分段整理未返回有效笔记".into());
            }
            notes.push_str(&note);
            notes.push('\n');
            rest = remaining;
        }
        // Preserve the original source identity even after multiple reductions.
        let mut envelope = json!({"notes":notes});
        if let Ok(original) = serde_json::from_str::<serde_json::Value>(&content) {
            for key in ["url", "title", "pageCount"] {
                if let Some(value) = original.get(key) {
                    envelope[key] = value.clone();
                }
            }
        }
        let reduced = envelope.to_string();
        if reduced.len() >= content.len() {
            return first;
        }
        content = reduced;
    }
    generate(content, None, progress, write).await
}

async fn generate<F, Fut>(
    input: String,
    think: Option<Think>,
    progress: &Progress,
    run: &mut F,
) -> Result<String, String>
where
    F: FnMut(String, Think) -> Fut,
    Fut: Future<Output = Result<String, StreamError>>,
{
    let mut pending = vec![(input, 0, false)];
    let mut result = String::new();
    while let Some((mut part, attempt, compact)) = pending.pop() {
        let context = Think {
            progress: progress.clone(),
            prefix: format!("{}{result}", think.as_ref().map_or("", |t| &t.prefix)),
        };
        let request = if compact {
            format!(
                "请精简输出，合并重复信息，保留必要来源和规定结构，控制在 1200 字内。\n\n{part}"
            )
        } else {
            part.clone()
        };
        match run(request, context).await {
            Ok(text) => {
                result.push_str(&text);
                if !pending.is_empty() {
                    result.push_str("\n\n");
                }
            }
            Err(StreamError::Context(message)) if think.is_none() => return Err(message),
            Err(error) if attempt == 2 || matches!(error, StreamError::Permanent(_)) => {
                return Err(error.message());
            }
            Err(error) => {
                // 仅拆分原文或中间笔记，最终正文必须使用完整输入。子块继承重试次数。
                let mut action = if think.is_some() {
                    "重试当前分组"
                } else {
                    "重新生成正文"
                };
                let compact = compact || matches!(error, StreamError::Capacity(_));
                if compact {
                    action = "精简输出后重试";
                }
                if think.is_some()
                    && matches!(
                        error,
                        StreamError::Timeout(_)
                            | StreamError::Capacity(_)
                            | StreamError::Context(_)
                    )
                {
                    let half = part.chars().count() / 2;
                    if half < 1000 && matches!(error, StreamError::Context(_)) {
                        return Err(error.message());
                    }
                    if half >= 1000 {
                        let middle = part.char_indices().nth(half).unwrap().0;
                        let cut = part[..middle]
                            .rfind('\n')
                            .filter(|&i| i >= middle / 2)
                            .map_or(middle, |i| i + 1);
                        pending.push((part.split_off(cut), attempt + 1, compact));
                        action = "缩小当前分组后重试";
                    }
                }
                progress.send(
                    "quick-read-retry",
                    "重试",
                    "running",
                    format!("{}，{action}（{}/2）", error.message(), attempt + 1),
                );
                pending.push((part, attempt + 1, compact));
                tokio::time::sleep(std::time::Duration::from_secs(1 << attempt)).await;
            }
        }
    }
    Ok(result)
}

async fn reduce<F, Fut>(
    title: &str,
    url: &str,
    pages: &[SitePage],
    progress: &Progress,
    mut summarize: F,
    as_json: bool,
) -> Result<String, String>
where
    F: FnMut(String, Think) -> Fut,
    Fut: Future<Output = Result<String, StreamError>>,
{
    let mut groups = site_batches(pages);
    let mut emitted = String::new();
    for level in 1..=MAX_LEVELS {
        let count = groups.len();
        let input_chars = groups
            .iter()
            .map(|group| group.chars().count())
            .sum::<usize>();
        let mut notes = Vec::with_capacity(count);
        for (index, group) in groups.into_iter().enumerate() {
            let number = index + 1;
            progress.send(
                "site-digest",
                "模型 · 分组整理正文要点",
                "running",
                format!(
                    "第 {level} 层 · 第 {number}/{count} 组 · {} 字",
                    group.chars().count()
                ),
            );
            let think = Think {
                progress: progress.clone(),
                prefix: format!("{emitted}## 第 {level} 层 · 第 {number}/{count} 组\n"),
            };
            let note = generate(group, Some(think), progress, &mut summarize)
                .await
                .map_err(|error| format!("整理第 {level} 层第 {number} 组正文失败：{error}"))?;
            let note = note.trim();
            if note.is_empty() {
                return Err(format!("第 {level} 层第 {number} 组未返回页面笔记"));
            }
            emitted.push_str(note);
            emitted.push_str("\n\n");
            notes.push(format!("## 第 {number} 组页面笔记\n{note}\n"));
        }
        let content = json!({
            "title": title, "url": url, "pageCount": pages.len(), "notes": notes.concat()
        })
        .to_string();
        if content.chars().count() <= FINAL_CHARS {
            return Ok(if as_json { content } else { notes.concat() });
        }
        if notes.iter().map(|note| note.chars().count()).sum::<usize>() >= input_chars {
            break;
        }
        groups = batches(notes);
    }
    Err("笔记归并后仍然过长，无法完整汇总，请缩小阅读范围或更换模型".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timeout_splits_only_failed_input_and_keeps_completed_parts() {
        let input = format!("{}\n{}", "甲".repeat(1800), "乙".repeat(1900));
        let mut calls = Vec::new();
        let progress = Progress(None);
        let think = Think {
            progress: progress.clone(),
            prefix: String::new(),
        };
        let output = generate(input.clone(), Some(think), &progress, &mut |part, _| {
            calls.push(part);
            std::future::ready(match calls.len() {
                1 => Err(StreamError::Timeout("超时".into())),
                2 => Ok("前半".into()),
                3 => Err(StreamError::Transient("断开".into())),
                4 => Ok("后半".into()),
                _ => panic!(),
            })
        })
        .await
        .unwrap();
        assert_eq!(calls[1..3].concat(), input);
        assert_eq!(calls[2], calls[3]);
        assert_eq!(output, "前半\n\n后半");
    }

    #[tokio::test]
    async fn context_recovery_keeps_every_segment_and_original_url() {
        let input = json!({"url":"https://example.org","article":"甲".repeat(8200)}).to_string();
        let mut parts = Vec::new();
        let mut writes = 0;
        let result = write_with_recovery(
            input.clone(),
            &Progress(None),
            &mut |text, _| {
                writes += 1;
                std::future::ready(if writes == 1 {
                    Err(StreamError::Context("模型上下文超过传输预算".into()))
                } else {
                    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                    assert_eq!(value["url"], "https://example.org");
                    assert_eq!(value["notes"], "1\n2\n3\n");
                    Ok("完成".into())
                })
            },
            &mut |part, _| {
                parts.push(part);
                std::future::ready(Ok(parts.len().to_string()))
            },
        )
        .await
        .unwrap();
        assert_eq!(parts.concat(), input);
        assert_eq!(result, "完成");
    }

    #[tokio::test]
    async fn capacity_retries_with_full_source_and_shorter_output() {
        let mut calls = 0;
        let result = generate("原文".into(), None, &Progress(None), &mut |input, _| {
            calls += 1;
            std::future::ready(if calls == 1 {
                Err(StreamError::from("模型达到输出长度上限".to_string()))
            } else {
                assert!(input.contains("精简输出") && input.ends_with("原文"));
                Ok("完整笔记".into())
            })
        })
        .await
        .unwrap();
        assert_eq!(result, "完整笔记");
    }

    #[tokio::test]
    async fn final_generation_retries_twice_without_splitting() {
        let input = "完整材料".repeat(1000);
        let mut calls = 0;
        let result = generate(input.clone(), None, &Progress(None), &mut |part, _| {
            assert_eq!(part, input);
            calls += 1;
            std::future::ready(Err(StreamError::Timeout("超时".into())))
        })
        .await;
        assert_eq!(calls, 3);
        assert_eq!(result.unwrap_err(), "超时");
    }

    #[test]
    fn site_batching_covers_every_page_without_loss() {
        let pages = (0..4)
            .map(|index| SitePage {
                title: format!("页面 {index}"),
                url: format!("https://example.com/p{index}"),
                body: format!("标记{index}-{}{}", "内容".repeat(5_000), index),
            })
            .collect::<Vec<_>>();
        let groups = site_batches(&pages);
        assert!(groups.len() > 1);
        let joined = groups.concat();
        for page in &pages {
            assert!(joined.contains(&page.title));
            assert!(joined.contains(&page.url));
            assert!(joined.contains(&page.body));
        }
    }

    #[tokio::test]
    async fn multi_level_digest_keeps_the_last_group() {
        let pages = (0..15)
            .map(|index| SitePage {
                title: format!("页面 {index}"),
                url: format!("https://example.com/p{index}"),
                body: format!("标记[{index}]\n{}", "文".repeat(15_000)),
            })
            .collect::<Vec<_>>();
        let mut calls = 0;
        let result = reduce(
            "网站",
            "https://example.com",
            &pages,
            &Progress(None),
            |group, _think| {
                assert!(group.chars().count() <= BATCH_CHARS);
                calls += 1;
                let markers = group
                    .lines()
                    .filter(|line| line.starts_with("标记"))
                    .collect::<Vec<_>>()
                    .join("\n");
                std::future::ready(Ok(format!("{markers}\n{}", "摘".repeat(5_900))))
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(calls, 15 + 4);
        assert!(result.chars().count() <= FINAL_CHARS);
        for index in 0..pages.len() {
            assert!(result.contains(&format!("标记[{index}]")));
        }
    }
}
