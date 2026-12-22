use super::{DIGEST_INSTRUCTIONS, Progress, SitePage};
use crate::{agent::completion::complete_with_timeout, models::Model};
use serde_json::json;
use std::future::Future;

const BATCH_CHARS: usize = 28_000;
const SINGLE_PASS_CHARS: usize = 60_000;
const FINAL_CHARS: usize = 80_000;
const MAX_LEVELS: usize = 8;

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
    model: &Model,
    key: &str,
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
    reduce(title, url, pages, progress, |batch| {
        complete_with_timeout(
            model,
            key,
            json!([
                {"role":"system","content":instructions},
                {"role":"user","content":batch}
            ]),
            120,
        )
    })
    .await
}

async fn reduce<F, Fut>(
    title: &str,
    url: &str,
    pages: &[SitePage],
    progress: &Progress,
    mut summarize: F,
) -> Result<String, String>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<String, String>>,
{
    let mut groups = site_batches(pages);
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
                "正在整理网站各页面要点",
                "running",
                format!(
                    "第 {level} 层 · 第 {number}/{count} 组 · {} 字",
                    group.chars().count()
                ),
            );
            let note = summarize(group)
                .await
                .map_err(|error| format!("整理网站分页内容失败：{error}"))?;
            let note = note.trim();
            if note.is_empty() {
                return Err(format!("第 {level} 层第 {number} 组未返回页面笔记"));
            }
            notes.push(format!("## 第 {number} 组页面笔记\n{note}\n"));
        }
        let content = json!({
            "title": title, "url": url, "pageCount": pages.len(), "notes": notes.concat()
        })
        .to_string();
        if content.chars().count() <= FINAL_CHARS {
            return Ok(content);
        }
        if notes.iter().map(|note| note.chars().count()).sum::<usize>() >= input_chars {
            break;
        }
        groups = batches(notes);
    }
    Err("网站笔记归并后仍然过长，无法完整汇总，请缩小阅读范围或更换模型".into())
}

#[cfg(test)]
mod tests {
    use super::*;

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
            |group| {
                assert!(group.chars().count() <= BATCH_CHARS);
                calls += 1;
                let markers = group
                    .lines()
                    .filter(|line| line.starts_with("标记"))
                    .collect::<Vec<_>>()
                    .join("\n");
                std::future::ready(Ok(format!("{markers}\n{}", "摘".repeat(5_900))))
            },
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
