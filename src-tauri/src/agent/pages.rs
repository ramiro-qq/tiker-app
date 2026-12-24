//! Content readers. GitHub uses repository contents, not its navigation shell.
use super::{
    contracts::Source,
    policy::*,
    research::{body_text, fetch_scoped, page_title, public_url},
};
use base64::Engine;
use scraper::{Html, Selector};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Clone)]
pub(crate) struct Page {
    // New explore host retains readable original text separately from the legacy focused excerpt.
    pub(crate) body: String,
    pub(crate) original_bytes: usize,
    pub(crate) truncated: bool,
    pub(crate) source: Source,
    pub(crate) links: Vec<(String, String)>,
    // Unranked same-page links used when traversing a whole site instead of querying a topic.
    pub(crate) all_links: Vec<String>,
    pub(crate) links_limited: bool,
    pub(crate) notice: Option<String>,
}

const MAX_SITE_LINKS: usize = 400;
const SKIP_EXTENSIONS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".css", ".js", ".mjs", ".map",
    ".json", ".xml", ".zip", ".tar", ".gz", ".7z", ".rar", ".mp4", ".webm", ".mp3", ".wav", ".pdf",
    ".woff", ".woff2", ".ttf", ".eot",
];
const SKIP_PATH_SEGMENTS: &[&str] = &[
    "login", "signin", "sign-in", "signup", "sign-up", "register", "logout", "signout", "account",
    "cart", "checkout", "search",
];

fn site_content_url(url: &reqwest::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let path = url.path().to_lowercase();
    if SKIP_EXTENSIONS.iter().any(|ext| path.ends_with(ext)) {
        return false;
    }
    !path
        .split('/')
        .filter(|part| !part.is_empty())
        .any(|part| SKIP_PATH_SEGMENTS.contains(&part))
}

pub(crate) fn is_site_link(url: &reqwest::Url) -> bool {
    public_url(url.as_str()).is_ok() && site_content_url(url) && !navigation(url, "")
}

pub(crate) fn site_url_key(url: &reqwest::Url) -> String {
    let mut url = url.clone();
    url.set_fragment(None);
    // 仅去重已知跟踪参数，不重新编码其余查询串。
    if let Some(query) = url.query() {
        let kept = query
            .split('&')
            .filter(|pair| {
                let name = pair.split('=').next().unwrap();
                !name.starts_with("utm_") && !matches!(name, "fbclid" | "gclid")
            })
            .collect::<Vec<_>>();
        let query = (!kept.is_empty()).then(|| kept.join("&"));
        url.set_query(query.as_deref());
    }
    url.into()
}

pub(crate) fn site_scope_contains(seed: &reqwest::Url, candidate: &reqwest::Url) -> bool {
    if seed.host_str().is_none() || seed.host_str() != candidate.host_str() {
        return false;
    }
    if seed.host_str() == Some("github.com") {
        let mut root = seed.path().split('/').filter(|part| !part.is_empty());
        if let (Some(owner), Some(repo)) = (root.next(), root.next()) {
            let mut parts = candidate.path().trim_matches('/').split('/');
            return parts.next() == Some(owner) && parts.next() == Some(repo);
        }
    }
    true
}

fn collect_site_links(
    base: &str,
    candidates: impl IntoIterator<Item = impl AsRef<str>>,
) -> (Vec<String>, bool) {
    let Ok(base_url) = public_url(base) else {
        return Default::default();
    };
    let mut seen = HashSet::from([site_url_key(&base_url)]);
    let mut links = Vec::new();
    for raw in candidates {
        let href = raw.as_ref().trim();
        if href.is_empty() || href.starts_with('#') {
            continue;
        }
        let Ok(mut url) = base_url.join(href) else {
            continue;
        };
        if !site_scope_contains(&base_url, &url)
            || !is_site_link(&url)
            || !seen.insert(site_url_key(&url))
        {
            continue;
        }
        if links.len() == MAX_SITE_LINKS {
            return (links, true);
        }
        url.set_fragment(None);
        links.push(url.into());
    }
    (links, false)
}

fn site_links(html: &str, base: &str) -> (Vec<String>, bool) {
    let document = Html::parse_document(html);
    let selector = Selector::parse("a[href]").unwrap();
    let ignore = Selector::parse("[hidden],[aria-hidden=true],.related,.related-posts,.recommendations,.comments,.cookie-banner,.advertisement,.ads,.social-share,.breadcrumb,.breadcrumbs,form").unwrap();
    collect_site_links(
        base,
        document
            .select(&selector)
            .filter(|anchor| {
                if anchor
                    .ancestors()
                    .filter_map(scraper::ElementRef::wrap)
                    .any(|el| ignore.matches(&el))
                {
                    return false;
                }
                let mut directory = false;
                for el in anchor
                    .ancestors()
                    .filter_map(|node| node.value().as_element())
                {
                    match el.name() {
                        "header" | "footer" => return false,
                        "nav" | "aside" if !directory => {
                            let label = el.attr("aria-label").unwrap_or_default().to_lowercase();
                            directory = [
                                "文档目录",
                                "章节",
                                "table of contents",
                                "documentation",
                                "docs",
                            ]
                            .iter()
                            .any(|name| label.contains(name));
                            if !directory {
                                return false;
                            }
                        }
                        _ => {}
                    }
                }
                true
            })
            .filter_map(|anchor| anchor.value().attr("href")),
    )
}

pub(crate) fn is_restricted_preview(text: &str) -> bool {
    [
        "点击登录查看完整内容",
        "登录后查看全文",
        "登录后查看完整内容",
        "付费后查看全文",
        "订阅后阅读全文",
    ]
    .iter()
    .any(|marker| text.contains(marker))
        || text.to_lowercase().contains("sign in to read the full")
}

pub(crate) fn link_score(title: &str, path: &str, query: &str) -> usize {
    let hint = format!("{title} {path}").to_lowercase();
    let compact: String = hint.chars().filter(|c| c.is_alphanumeric()).collect();
    let mut score = 0;
    for token in query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 2)
    {
        if compact.contains(&token.to_lowercase()) {
            score += 20;
        }
    }
    // A Chinese question often has no word separators; reward matching pairs without taking a whole sentence as a token.
    let chinese: Vec<char> = query
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect();
    for pair in chinese.windows(2) {
        if hint.contains(&pair.iter().collect::<String>()) {
            score += 3;
        }
    }
    for word in [
        "doc",
        "guide",
        "learn",
        "tutorial",
        "start",
        "concept",
        "faq",
        "example",
        "overview",
        "readme",
        "文档",
        "入门",
        "教程",
        "概念",
        "案例",
        "指南",
        "常见问题",
        "技巧",
        "实践",
        "章节",
        "上下文",
    ] {
        if hint.contains(word) {
            score += 2;
        }
    }
    if path.to_lowercase().ends_with(".md") {
        score += 3;
    }
    score
}

fn navigation(url: &reqwest::Url, title: &str) -> bool {
    let title = title.to_lowercase();
    let path = url.path().to_lowercase();
    if [
        "login", "signin", "signup", "privacy", "terms", "pricing", "登录", "注册",
    ]
    .iter()
    .any(|word| title.contains(word) || path.split('/').any(|part| part == *word))
    {
        return true;
    }
    if [".png", ".jpg", ".svg", ".gif", ".zip", ".mp4"]
        .iter()
        .any(|ext| path.ends_with(ext))
    {
        return true;
    }
    if url.host_str() == Some("github.com") {
        let parts: Vec<_> = path.trim_matches('/').split('/').collect();
        return parts.len() < 2
            || parts
                .get(2)
                .is_some_and(|part| !["blob", "tree", "raw"].contains(part));
    }
    [".png", ".jpg", ".svg", ".gif", ".zip", ".mp4"]
        .iter()
        .any(|ext| path.ends_with(ext))
}

pub(crate) fn rank_links(
    candidates: Vec<(String, String)>,
    base: &str,
    query: &str,
) -> Vec<(String, String)> {
    let Ok(base) = public_url(base) else {
        return vec![];
    };
    let mut seen = HashSet::new();
    let mut ranked = Vec::new();
    for (title, raw) in candidates {
        let Ok(mut url) = base.join(&raw) else {
            continue;
        };
        url.set_fragment(None);
        if public_url(url.as_str()).is_err()
            || url == base
            || navigation(&url, &title)
            || !seen.insert(url.to_string())
        {
            continue;
        }
        // Score the link itself, never the common repository/site prefix (e.g. ai-guide).
        let path = if url.host_str() == Some("github.com") {
            url.path().split('/').skip(5).collect::<Vec<_>>().join("/")
        } else {
            url.path().to_owned()
        };
        let score = link_score(&title, &path, query);
        if score > 0 {
            ranked.push((
                score,
                title.chars().take(200).collect::<String>(),
                url.to_string(),
            ));
        }
    }
    ranked.sort_by_key(|item| std::cmp::Reverse(item.0));
    ranked
        .into_iter()
        .take(MAX_PAGE_LINKS)
        .map(|(_, title, url)| (title, url))
        .collect()
}

pub(crate) fn html_links(html: &str, base: &str, query: &str) -> Vec<(String, String)> {
    let doc = Html::parse_document(html);
    let containers = [
        "article",
        "[data-testid='readme']",
        ".markdown-body",
        "main",
        "body",
    ];
    let root = containers
        .iter()
        .find_map(|selector| doc.select(&Selector::parse(selector).unwrap()).next());
    let selector = Selector::parse("a[href]").unwrap();
    let anchors: Vec<_> = match root {
        Some(root) => root.select(&selector).collect(),
        None => doc.select(&selector).collect(),
    };
    let candidates = anchors
        .into_iter()
        .filter(|anchor| {
            !anchor.ancestors().any(|node| {
                node.value()
                    .as_element()
                    .is_some_and(|el| ["nav", "header", "footer", "aside"].contains(&el.name()))
            })
        })
        .filter_map(|anchor| {
            let href = anchor.value().attr("href")?;
            if href.starts_with('#') {
                return None;
            }
            Some((anchor.text().collect::<Vec<_>>().join(" "), href.to_owned()))
        })
        .collect();
    rank_links(candidates, base, query)
}

// Inline, reference-style and autolinks from Markdown. Code fences are not crawl instructions.
fn markdown_candidates(text: &str) -> Vec<(String, String)> {
    let mut definitions = std::collections::HashMap::new();
    let mut body = String::new();
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") || line.trim_start().starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        if let Some((key, target)) = line
            .trim()
            .strip_prefix('[')
            .and_then(|s| s.split_once("]:"))
        {
            definitions.insert(
                key.to_lowercase(),
                target
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_matches(['<', '>'])
                    .to_owned(),
            );
        } else {
            body.push_str(line);
            body.push('\n');
        }
    }
    let mut candidates = Vec::new();
    let mut rest = body.as_str();
    while let Some(start) = rest.find('[') {
        let image = start > 0 && rest.as_bytes()[start - 1] == b'!';
        rest = &rest[start + 1..];
        let Some((label, after)) = rest.split_once(']') else {
            break;
        };
        rest = after;
        if image {
            continue;
        }
        if let Some(after) = after.strip_prefix('(') {
            let mut depth = 0;
            let end = after.char_indices().find_map(|(i, c)| {
                if c == ')' && depth == 0 {
                    Some(i)
                } else {
                    if c == '(' {
                        depth += 1;
                    }
                    if c == ')' {
                        depth -= 1;
                    }
                    None
                }
            });
            if let Some(end) = end {
                let raw = after[..end]
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_matches(['<', '>']);
                candidates.push((label.to_owned(), raw.to_owned()));
                rest = &after[end + 1..];
            }
        } else {
            let key = after
                .strip_prefix('[')
                .and_then(|s| s.split_once(']'))
                .map(|(key, _)| if key.is_empty() { label } else { key })
                .unwrap_or(label);
            if let Some(target) = definitions.get(&key.to_lowercase()) {
                candidates.push((label.to_owned(), target.clone()));
            }
        }
    }
    for raw in super::research::input_urls(&body) {
        candidates.push((String::new(), raw));
    }
    candidates
}

pub(crate) fn markdown_links(text: &str, base: &str, query: &str) -> Vec<(String, String)> {
    rank_links(markdown_candidates(text), base, query)
}

#[derive(Clone, Copy, PartialEq)]
enum ReadMode {
    Research,
    Article,
    Site,
}

fn focused_excerpt(text: &str, query: &str) -> String {
    let chars: Vec<_> = text.chars().collect();
    if chars.len() <= MAX_EXCERPT_CHARS {
        return text.to_owned();
    }
    let blocks: Vec<String> = chars
        .chunks(1100)
        .map(|part| part.iter().collect())
        .collect();
    let mut scores: Vec<_> = blocks
        .iter()
        .enumerate()
        .map(|(index, block)| (index, link_score(block, "", query)))
        .collect();
    scores.sort_by_key(|item| std::cmp::Reverse(item.1));
    let mut chosen = std::collections::BTreeSet::from([0]);
    for (index, _) in scores {
        if chosen.len() >= 7 {
            break;
        }
        chosen.insert(index);
        if index + 1 < blocks.len() && chosen.len() < 7 {
            chosen.insert(index + 1);
        }
    }
    let excerpt = chosen
        .into_iter()
        .map(|index| blocks[index].as_str())
        .collect::<Vec<_>>()
        .join("\n[正文节选分隔]\n");
    format!("[长文已按学习目标节选，未覆盖原文全部内容]\n{excerpt}")
        .chars()
        .take(MAX_EXCERPT_CHARS)
        .collect()
}

#[cfg(test)]
pub(crate) fn site_page_from_text(text: &str, url: &str) -> Page {
    parse_page(text, url, "", "", ReadMode::Site)
}

#[cfg(test)]
pub(crate) fn page_from_text(text: &str, url: &str, title: &str, query: &str) -> Page {
    parse_page(text, url, title, query, ReadMode::Research)
}

fn readable_body(html: &str) -> String {
    use dom_smoothie::{Config, Readability, TextMode};
    let mut document = Html::parse_document(html);
    let noise = Selector::parse("script,style,noscript,nav,footer,form,iframe,[hidden],[aria-hidden=true],[role=navigation],[role=banner],[role=contentinfo],.sidebar,.breadcrumb,.breadcrumbs,.cookie-banner,.advertisement,.ads,.related,.related-posts,.recommendations,.comments,.social-share,.pagination,.toc,.table-of-contents,.edit-page-link").unwrap();
    let remove: Vec<_> = document.select(&noise).map(|el| el.id()).collect();
    for id in remove {
        document.tree.get_mut(id).unwrap().detach();
    }
    let main = Selector::parse("article,main,[role=main],.markdown-body,.theme-doc-markdown,.vp-doc,.md-content,.article-content,.post-content").unwrap();
    let region = document
        .select(&main)
        .max_by_key(|el| el.text().map(str::len).sum::<usize>());
    let cleaned = region.map_or_else(|| document.html(), |el| el.html());
    let html = cleaned.as_str();
    let config = Config {
        text_mode: TextMode::Markdown,
        strict_visibility: true,
        max_elements_to_parse: 50_000,
        ..Config::default()
    };
    if let Ok(mut reader) = Readability::new(html, None, Some(config))
        && let Ok(article) = reader.parse()
        && article.text_content.trim().chars().count() >= 80
    {
        return article.text_content.trim().to_owned();
    }
    if region.is_some() {
        body_text(html)
    } else {
        let blocks = Selector::parse("h1,h2,h3,h4,p,pre,li,blockquote,tr").unwrap();
        document
            .select(&blocks)
            .filter(|el| {
                !el.ancestors()
                    .filter_map(scraper::ElementRef::wrap)
                    .any(|parent| blocks.matches(&parent))
            })
            .map(|el| el.text().collect::<String>())
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

fn parse_page(text: &str, url: &str, title: &str, query: &str, mode: ReadMode) -> Page {
    let lower = text.trim_start().to_lowercase();
    let html = lower.starts_with("<!doctype")
        || lower.contains("<html")
        || lower.contains("<article")
        || lower.contains("<main")
        || lower.contains("<body");
    let restricted = is_restricted_preview(text);
    let excerpt = if restricted {
        String::new()
    } else if html {
        if mode == ReadMode::Research {
            body_text(text)
        } else {
            readable_body(text)
        }
    } else {
        text.to_owned()
    };
    let original_bytes = excerpt.len();
    let mut end = original_bytes.min(512 * 1024);
    while !excerpt.is_char_boundary(end) {
        end -= 1;
    }
    let (all_links, links_limited) = match mode {
        ReadMode::Site if html => site_links(text, url),
        ReadMode::Site => collect_site_links(
            url,
            markdown_candidates(text).into_iter().map(|(_, href)| href),
        ),
        _ => Default::default(),
    };
    Page {
        body: excerpt[..end].to_owned(),
        original_bytes,
        truncated: end < original_bytes,
        notice: restricted.then(|| "页面仅提供预览，需要登录或订阅才能阅读完整正文".into()),
        source: Source {
            title: if html {
                page_title(text, title)
            } else {
                title.to_owned()
            },
            url: url.to_owned(),
            excerpt: focused_excerpt(&excerpt, query),
            origin_url: None,
        },
        links: match mode {
            ReadMode::Research if html => html_links(text, url, query),
            ReadMode::Research => markdown_links(text, url, query),
            _ => vec![],
        },
        all_links,
        links_limited,
    }
}

pub(crate) fn github_api_url(url: &reqwest::Url) -> Option<reqwest::Url> {
    if url.host_str() != Some("github.com") {
        return None;
    }
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    if parts.len() < 2 || parts[..2].iter().any(|p| p.is_empty()) {
        return None;
    }
    let root = format!(
        "https://api.github.com/repos/{}/{}",
        parts[0],
        parts[1].trim_end_matches(".git")
    );
    if parts.len() == 2 {
        return reqwest::Url::parse(&format!("{root}/readme")).ok();
    }
    if parts.len() < 4 || !["blob", "tree", "raw"].contains(&parts[2]) {
        return None;
    }
    let path = parts[4..].join("/");
    let mut api = reqwest::Url::parse(&format!("{root}/contents/{path}")).ok()?;
    api.set_query(Some(&format!("ref={}", parts[3])));
    Some(api)
}

#[cfg(test)]
pub(crate) fn github_page(value: &Value, input: &str, query: &str) -> Result<Page, String> {
    parse_github(value, input, query, ReadMode::Research)
}

fn parse_github(value: &Value, input: &str, query: &str, mode: ReadMode) -> Result<Page, String> {
    if let Some(entries) = value.as_array() {
        let candidates = entries
            .iter()
            .filter_map(|entry| {
                Some((
                    entry["name"].as_str()?.to_owned(),
                    entry["html_url"].as_str()?.to_owned(),
                ))
            })
            .collect::<Vec<(String, String)>>();
        let (all_links, links_limited) = if mode == ReadMode::Site {
            collect_site_links(input, candidates.iter().map(|(_, raw)| raw))
        } else {
            Default::default()
        };
        return Ok(Page {
            body: String::new(),
            original_bytes: 0,
            truncated: false,
            source: Source {
                title: "GitHub 文档目录".into(),
                url: input.into(),
                excerpt: String::new(),
                origin_url: None,
            },
            notice: None,
            links: if mode == ReadMode::Research {
                rank_links(candidates, input, query)
            } else {
                vec![]
            },
            all_links,
            links_limited,
        });
    }
    if value["encoding"] != "base64" {
        return Err("GitHub 未返回可读取文件内容".into());
    }
    let encoded = value["content"]
        .as_str()
        .ok_or("GitHub 文件正文缺失")?
        .split_whitespace()
        .collect::<String>();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "GitHub 文件正文编码无效")?;
    if bytes.len() > MAX_SOURCE_BYTES {
        return Err("GitHub 文档过大".into());
    }
    let body = String::from_utf8(bytes).map_err(|_| "GitHub 文件不是 UTF-8 文本")?;
    let url = value["html_url"]
        .as_str()
        .ok_or("GitHub 文件来源链接缺失")?;
    public_url(url)?;
    Ok(parse_page(
        &body,
        url,
        value["name"].as_str().unwrap_or("GitHub 文档"),
        query,
        mode,
    ))
}

pub(crate) async fn read_page(
    client: &reqwest::Client,
    input: &str,
    query: &str,
) -> Result<Page, String> {
    read_with(client, input, query, ReadMode::Research, false).await
}

pub(crate) async fn read_article(client: &reqwest::Client, input: &str) -> Result<Page, String> {
    read_with(client, input, "", ReadMode::Article, false).await
}

pub(crate) async fn read_site_page(client: &reqwest::Client, input: &str) -> Result<Page, String> {
    read_with(client, input, "", ReadMode::Site, false).await
}

pub(crate) async fn read_restricted_page(
    client: &reqwest::Client,
    input: &str,
    query: &str,
) -> Result<Page, String> {
    read_with(client, input, query, ReadMode::Research, true).await
}

fn arxiv_id(url: &reqwest::Url) -> Option<&str> {
    if url.host_str() != Some("arxiv.org") {
        return None;
    }
    let id = url
        .path()
        .strip_prefix("/pdf/")
        .or_else(|| url.path().strip_prefix("/abs/"))?
        .trim_end_matches(".pdf");
    let base = id.split_once('v').map_or(id, |(base, _)| base);
    let (date, num) = base.split_once('.')?;
    (date.len() == 4
        && (4..=5).contains(&num.len())
        && date.bytes().chain(num.bytes()).all(|c| c.is_ascii_digit())
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || c == b'.' || c == b'v'))
    .then_some(id)
}
async fn read_with(
    client: &reqwest::Client,
    input: &str,
    query: &str,
    mode: ReadMode,
    restricted: bool,
) -> Result<Page, String> {
    let url = public_url(input)?;
    let fetch = |url| fetch_scoped(client, url, restricted || mode != ReadMode::Research);
    if let Some(id) = arxiv_id(&url) {
        for format in ["html", "pdf", "abs"] {
            let mut candidate = url.clone();
            candidate.set_path(&format!("/{format}/{id}"));
            if let Ok((body, resolved)) = fetch(candidate).await {
                let mut page = parse_page(&body, resolved.as_str(), input, query, mode);
                if format == "abs" || resolved.path().starts_with("/abs/") {
                    if mode != ReadMode::Research {
                        return Err("论文仅摘要可读，请提供完整原文".into());
                    }
                    page.notice = Some("论文仅摘要可读，不能作为完整证据".into());
                    return Ok(page);
                }
                if page.body.len() > 500
                    && !page.truncated
                    && page.notice.is_none()
                    && (format == "pdf"
                        || body.contains("ltx_document")
                        || body.contains("ltx_section"))
                {
                    return Ok(page);
                }
            }
        }
        return Err("无法获取论文完整正文".into());
    }
    let mut api_error = None;
    if let Some(api) = github_api_url(&url).filter(|_| !restricted) {
        match fetch(api)
            .await
            .and_then(|(body, _)| {
                serde_json::from_str::<Value>(&body).map_err(|_| "GitHub 返回的目录数据无效".into())
            })
            .and_then(|value| parse_github(&value, input, query, mode))
        {
            Ok(mut page) => {
                if mode != ReadMode::Article
                    && page.links.is_empty()
                    && page.all_links.is_empty()
                    && url.path().trim_matches('/').split('/').count() == 2
                {
                    let api = reqwest::Url::parse(&format!(
                        "https://api.github.com/repos/{}/contents",
                        url.path().trim_matches('/')
                    ))
                    .map_err(|_| "GitHub 仓库链接无效")?;
                    if let Ok((body, _)) = fetch(api).await
                        && let Ok(value) = serde_json::from_str::<Value>(&body)
                        && let Ok(directory) = parse_github(&value, input, query, mode)
                    {
                        page.links = directory.links;
                        page.all_links = directory.all_links;
                        page.links_limited = directory.links_limited;
                    }
                }
                return Ok(page);
            }
            Err(error) => api_error = Some(error),
        }
    }
    let (body, resolved) = fetch(url).await.map_err(|error| match api_error {
        Some(api) => format!("GitHub 正文接口：{api}；网页读取：{error}"),
        None => error,
    })?;
    Ok(parse_page(&body, resolved.as_str(), input, query, mode))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paper_candidates_preserve_versions() {
        for path in ["pdf/2210.03629v2.pdf", "abs/2210.03629v2"] {
            assert_eq!(
                arxiv_id(&public_url(&format!("https://arxiv.org/{path}")).unwrap()),
                Some("2210.03629v2")
            );
        }
        assert_eq!(
            arxiv_id(&public_url("https://example.org/pdf/2210.03629").unwrap()),
            None
        );
    }
    #[test]
    fn filters_boilerplate_inside_documentation() {
        let html = format!(
            "<main><div class='related'><a href='/promo'>广告推荐</a>{}</div><h2>安装</h2><p>{}</p><pre><code>cargo run</code></pre><table><tr><th>参数</th></tr><tr><td>port</td></tr></table></main>",
            "广告推荐".repeat(80),
            "按步骤安装并配置运行环境。".repeat(20)
        );
        let page = site_page_from_text(&html, "https://example.org/");
        assert!(page.body.contains("cargo run") && page.body.contains("port"));
        assert!(!page.body.contains("广告推荐"));
        assert!(page.all_links.is_empty());
    }

    // 真实站点对比验证：设置 QUICKREAD_FIXTURE_DIR 指向存放 .html 样本的目录后运行。
    #[test]
    fn real_page_extraction_comparison() {
        let Ok(dir) = std::env::var("QUICKREAD_FIXTURE_DIR") else {
            return;
        };
        let key_terms = [("rust-book", "ownership"), ("react-docs", "props")];
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|e| e != "html") {
                continue;
            }
            let html = std::fs::read_to_string(&path).unwrap();
            let name = path.file_name().unwrap().to_string_lossy().to_lowercase();
            let url = format!(
                "https://example.org/{}",
                path.file_name().unwrap().to_string_lossy()
            );
            let old = body_text(&html);
            let new = site_page_from_text(&html, &url);
            let (old_n, new_n) = (old.trim().chars().count(), new.body.trim().chars().count());
            println!(
                "{name}: 旧路径 {old_n} 字符 → 新路径 {new_n} 字符（{:.0}%）",
                new_n as f64 / old_n.max(1) as f64 * 100.0
            );
            println!(
                "  旧路径含样板: Copyright={} Previous={}",
                old.contains("Copyright"),
                old.contains("Previous")
            );
            println!(
                "  新路径含样板: Copyright={} Previous={}",
                new.body.contains("Copyright"),
                new.body.contains("Previous")
            );
            println!(
                "  旧正文开头: {}",
                old.trim().chars().take(120).collect::<String>()
            );
            println!(
                "  新正文开头: {}",
                new.body.trim().chars().take(120).collect::<String>()
            );
            assert!(new_n > 200, "正文不应被清空");
            assert!(
                !new.body.contains("Copyright") && !new.body.contains("Previous"),
                "样板噪音应被剔除"
            );
            let term = key_terms
                .iter()
                .find(|(id, _)| name.starts_with(id))
                .map(|(_, t)| *t)
                .unwrap_or("the");
            assert!(
                new.body.to_lowercase().contains(term),
                "关键正文词 {term} 应保留"
            );
        }
    }

    #[test]
    fn readability_keeps_article_structure_and_discovers_navigation_separately() {
        let html = format!(
            "<body><nav aria-label='文档目录'><a href='/next'>导航噪声</a></nav><article><h2>配置步骤</h2><p>{}</p><pre><code>cargo run</code></pre></article><footer>页脚噪声</footer></body>",
            "本节介绍如何配置本地开发环境，以及验证运行结果。".repeat(30)
        );
        let page = site_page_from_text(&html, "https://example.org/");
        assert!(page.body.contains("## 配置步骤"));
        assert!(page.body.contains("cargo run"));
        assert!(!page.body.contains("噪声"));
        assert_eq!(page.all_links, ["https://example.org/next"]);
        let short = "<body><main>短页面</main></body>";
        assert_eq!(readable_body(short), body_text(short));
    }

    #[test]
    fn github_readme_is_decoded_as_markdown_with_relative_and_reference_links() {
        let markdown = format!(
            "# Vibe Coding\n{}\n[上下文技巧](docs/context.md)\n[实践案例][practice]\n[practice]: https://docs.example.com/guide\n",
            "先提供上下文，再分步实现和测试验证。".repeat(10)
        );
        let value = serde_json::json!({"encoding":"base64","content":base64::engine::general_purpose::STANDARD.encode(markdown.as_bytes()),"name":"README.md","html_url":"https://github.com/owner/repo/blob/dev/README.md"});
        let page = github_page(&value, "https://github.com/owner/repo", "上下文技巧").unwrap();
        assert!(page.source.excerpt.contains("分步实现"));
        assert!(
            page.links
                .iter()
                .any(|(_, url)| url == "https://github.com/owner/repo/blob/dev/docs/context.md")
        );
        assert!(
            page.links
                .iter()
                .any(|(_, url)| url == "https://docs.example.com/guide")
        );
        assert_eq!(
            github_api_url(&public_url("https://github.com/owner/repo").unwrap())
                .unwrap()
                .as_str(),
            "https://api.github.com/repos/owner/repo/readme"
        );
        assert_eq!(
            github_api_url(
                &public_url("https://github.com/owner/repo/blob/dev/docs/context.md").unwrap()
            )
            .unwrap()
            .as_str(),
            "https://api.github.com/repos/owner/repo/contents/docs/context.md?ref=dev"
        );
    }
    #[test]
    fn github_directory_discovers_docs_but_rejects_navigation_and_binary_assets() {
        let page=github_page(&serde_json::json!([
            {"name":"docs","html_url":"https://github.com/owner/repo/tree/main/docs"},
            {"name":"编程技巧.md","html_url":"https://github.com/owner/repo/blob/main/tips.md"},
            {"name":"tutorial.svg","html_url":"https://github.com/owner/repo/blob/main/tutorial.svg"},
            {"name":"issues","html_url":"https://github.com/owner/repo/issues"}
        ]),"https://github.com/owner/repo","编程技巧").unwrap();
        assert!(page.links.iter().any(|(_, url)| url.ends_with("/docs")));
        assert!(page.links.iter().any(|(_, url)| url.ends_with("/tips.md")));
        assert!(
            !page
                .links
                .iter()
                .any(|(_, url)| url.ends_with(".svg") || url.ends_with("issues"))
        );
    }
    #[test]
    fn long_documents_retain_the_requested_topic_instead_of_only_the_introduction() {
        let text = format!(
            "# 项目介绍\n{}\n# Vibe Coding 上下文技巧\n先提供项目约束，再逐步实现并测试验证。这是目标章节中的独特步骤。\n{}",
            "无关的项目安装与公告信息。\n".repeat(1200),
            "其他背景资料。\n".repeat(500)
        );
        let page = page_from_text(
            &text,
            "https://example.com/guide.md",
            "Guide",
            "Vibe Coding 上下文技巧",
        );
        assert!(page.source.excerpt.contains("目标章节中的独特步骤"));
        assert!(page.source.excerpt.chars().count() <= MAX_EXCERPT_CHARS);
    }

    #[test]
    fn a_login_gate_outside_the_article_rejects_the_preview_but_keeps_content_links() {
        let html = format!(
            "<html><main><article>{}<a href='/guide/chapter'>实践章节</a></article><div>点击登录查看完整内容</div></main></html>",
            "Vibe Coding课程简介与宣传内容。".repeat(20)
        );
        let page = page_from_text(
            &html,
            "https://example.com/guide",
            "Guide",
            "Vibe Coding 实践",
        );
        assert!(page.notice.is_some());
        assert!(page.source.excerpt.is_empty());
        assert_eq!(page.links[0].1, "https://example.com/guide/chapter");
    }

    #[test]
    fn only_in_scope_links_use_the_budget() {
        let base = "https://docs.example.com/";
        let mut html: String = (0..401)
            .map(|i| format!("<a href='https://external.example.org/{i}'>out</a>"))
            .collect();
        html.push_str("<a href='/docs'>docs</a>");
        assert_eq!(
            site_links(&html, base),
            (vec![format!("{base}docs")], false)
        );
        let (links, limited) =
            collect_site_links(base, (0..=MAX_SITE_LINKS).map(|i| format!("/docs/{i}")));
        assert_eq!(links.len(), MAX_SITE_LINKS);
        assert!(limited);
    }

    #[test]
    fn link_extraction_depends_on_read_mode() {
        let base = "https://example.org/";
        let text = "[Guide](/docs/guide.md)";
        let article = parse_page(text, base, "", "", ReadMode::Article);
        assert!(article.links.is_empty() && article.all_links.is_empty());
        let site = site_page_from_text(text, base);
        assert!(site.links.is_empty() && !site.all_links.is_empty());
        let research = page_from_text(text, base, "", "Guide");
        assert!(research.all_links.is_empty() && !research.links.is_empty());
    }

    #[test]
    fn site_links_keep_navigation_targets_and_remove_noise() {
        let html = r#"<html><body>
            <header><a href="/about">关于</a></header>
            <nav><a href="/news">新闻</a></nav>
            <footer><a href="/privacy">隐私</a></footer>
            <aside><nav aria-label="文档目录">
                <a href="alpha#intro">Alpha</a>
                <a href="/guide/alpha/">Alpha again</a>
                <a href="/login">登录</a>
                <a href="/logo.png">Logo</a>
                <a href="mailto:hi@example.com">Email</a>
            </nav></aside>
            <main><a href="../api/beta?utm_source=test">Beta</a></main>
        </body></html>"#;
        let (links, limited) = site_links(html, "https://docs.example.com/guide/");
        assert!(!limited);
        assert_eq!(
            links,
            vec![
                "https://docs.example.com/guide/alpha".to_owned(),
                "https://docs.example.com/guide/alpha/".to_owned(),
                "https://docs.example.com/api/beta?utm_source=test".to_owned(),
            ]
        );
        let page = site_page_from_text(
            "# Guide\n[API](../api/beta.md)",
            "https://docs.example.com/guide/index.md",
        );
        assert_eq!(
            page.all_links,
            vec!["https://docs.example.com/api/beta.md".to_owned()]
        );
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;
    #[tokio::test]
    #[ignore = "requires live GitHub and the machine's network/proxy configuration"]
    async fn supplied_github_repository_can_be_read_through_the_system_network() {
        let client = super::super::research::research_client().unwrap();
        let page = tokio::time::timeout(
            std::time::Duration::from_secs(40),
            read_page(
                &client,
                "https://github.com/liyupi/ai-guide",
                "Vibe Coding 技巧",
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            page.source.excerpt.chars().count() > 100,
            "must retrieve repository content, not merely a successful status"
        );
        assert!(
            !page.links.is_empty(),
            "must discover content links from the repository"
        );
        eprintln!(
            "Read {} characters from {}; content links: {:?}",
            page.source.excerpt.chars().count(),
            page.source.url,
            page.links
        );
        let tutorial = read_page(&client, "https://ai.codefather.cn/vibe", "Vibe Coding 技巧")
            .await
            .unwrap();
        eprintln!(
            "External tutorial: {}; readable characters: {}; boundary: {:?}",
            tutorial.source.url,
            tutorial.source.excerpt.chars().count(),
            tutorial.notice
        );
        if tutorial.notice.is_some() {
            assert!(
                tutorial.source.excerpt.is_empty(),
                "a restricted preview must not become teaching evidence"
            );
        }
    }
}

#[cfg(test)]
#[test]
#[ignore = "requires public fixtures from scripts/agentql-probe.mjs"]
fn agentql_baseline() {
    let dir = std::path::PathBuf::from(std::env::var_os("AGENTQL_FIXTURES").unwrap());
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|ext| ext != "html") {
            continue;
        }
        let html = std::fs::read_to_string(&path).unwrap();
        let url = std::fs::read_to_string(path.with_extension("url")).unwrap();
        let site = site_page_from_text(&html, &url);
        let research = page_from_text(&html, &url, "", "");
        let result = serde_json::json!({
            "quick": site.body, "navigation": site.all_links,
            "research": research.body, "links": research.links
        });
        std::fs::write(path.with_extension("json"), result.to_string()).unwrap();
    }
}
