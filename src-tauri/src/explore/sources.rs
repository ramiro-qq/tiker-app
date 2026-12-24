//! Public source transport with explicit completeness and search provenance.
use crate::agent::{
    pages::{Page, read_page},
    research::{SearchCandidates, public_url, research_client, search_with_provenance},
};
use serde_json::{Value, json};
fn fetch_result(page: Page) -> Value {
    let mut value = json!({"title":page.source.title,"url":page.source.url,"excerpt":page.body,"originalBytes":page.original_bytes,"truncated":page.truncated,"links":page.links.into_iter().map(|(title,url)|json!({"title":title,"url":url})).collect::<Vec<_>>(),"notice":page.notice});
    // Escaping control characters can make JSON much larger than the UTF-8 source.
    // Leave room for the enclosing RPC response without duplicating the body.
    while serde_json::to_vec(&value).map_or(usize::MAX, |b| b.len()) >= super::MAX_FRAME - 4096 {
        let body = value["excerpt"].as_str().unwrap_or("");
        let mut end = body.len() * 3 / 4;
        while !body.is_char_boundary(end) {
            end -= 1;
        }
        value["excerpt"] = json!(&body[..end]);
        value["truncated"] = json!(true);
        if end == 0 {
            value["links"] = json!([]);
            value["notice"] = json!("正文超过协议传输上限，已截断，不能作为完整原文");
            break;
        }
    }
    value
}
fn search_plan(params: &Value) -> Result<(String, Vec<String>, String), String> {
    let mut query = params["query"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096)
        .ok_or("搜索词无效")?
        .to_owned();
    let requested = params["channel"]
        .as_str()
        .unwrap_or("web")
        .trim()
        .to_lowercase();
    let mut domains = match params.get("domains") {
        None => Vec::new(),
        Some(value) => value
            .as_array()
            .filter(|d| d.len() <= 8)
            .ok_or("搜索域名列表无效")?
            .iter()
            .map(|d| {
                d.as_str()
                    .map(str::to_lowercase)
                    .ok_or("搜索域名无效".to_owned())
            })
            .collect::<Result<Vec<_>, _>>()?,
    };
    let channel_domain = match requested.as_str() {
        "juejin" | "juejin.cn" => Some("juejin.cn"),
        "toutiao" | "toutiao.com" => Some("toutiao.com"),
        "github" | "github.com" => Some("github.com"),
        _ => None,
    };
    if let Some(domain) = channel_domain {
        if domains
            .iter()
            .any(|d| d != domain && !d.ends_with(&format!(".{domain}")))
        {
            return Err("指定渠道与搜索域名不一致".into());
        }
        if domains.is_empty() {
            domains.push(domain.into());
        }
    }
    for domain in &domains {
        if domain.is_empty()
            || !domain
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        {
            return Err("搜索域名无效".into());
        }
    }
    if !domains.is_empty() {
        query.push_str(&format!(
            " ({})",
            domains
                .iter()
                .map(|d| format!("site:{d}"))
                .collect::<Vec<_>>()
                .join(" OR ")
        ));
    }
    Ok((query, domains, requested))
}
fn search_result(
    search: SearchCandidates,
    requested: &str,
    domains: &[String],
    limit: usize,
) -> Value {
    let indirect = !matches!(requested, "web" | "duckduckgo" | "bing" | "");
    let mut reasons = Vec::new();
    if indirect {
        reasons.push(if domains.is_empty() {
            format!("未配置 {requested} 直连搜索适配器，改用公开搜索引擎执行相同查询")
        } else {
            format!("未直连 {requested}，改用公开搜索引擎站点检索；候选仍须读取原文")
        });
    }
    if let Some(reason) = search.reason {
        reasons.push(reason);
    }
    let results = search
        .links
        .into_iter()
        .filter(|(_, url)| {
            public_url(url).is_ok()
                && (domains.is_empty()
                    || reqwest::Url::parse(url)
                        .ok()
                        .and_then(|u| u.host_str().map(str::to_owned))
                        .is_some_and(|host| {
                            domains
                                .iter()
                                .any(|d| host == *d || host.ends_with(&format!(".{d}")))
                        }))
        })
        .take(limit)
        .map(|(title, url)| json!({"title":title,"url":url}))
        .collect::<Vec<_>>();
    json!({"results":results,"requestedChannel":requested,"actualProvider":search.provider,"degraded":indirect||search.fallback||search.provider.is_none(),"reason":if reasons.is_empty(){None}else{Some(reasons.join("；"))}})
}
pub(super) async fn call(method: &str, params: &Value) -> Result<Value, String> {
    let client = research_client()?;
    if method == "host.search" {
        let (query, domains, requested) = search_plan(params)?;
        let search = search_with_provenance(&client, &query, Some(&requested)).await;
        return Ok(search_result(
            search,
            &requested,
            &domains,
            params["limit"].as_u64().unwrap_or(8).clamp(1, 20) as usize,
        ));
    }
    let url = params["url"].as_str().ok_or("缺少来源 URL")?;
    if method == "host.github" && public_url(url)?.host_str() != Some("github.com") {
        return Err("GitHub 读取器只接受 github.com 公开 URL".into());
    }
    Ok(fetch_result(if params["scoped"] == true {
        crate::agent::pages::read_restricted_page(
            &client,
            url,
            params["query"].as_str().unwrap_or(""),
        )
        .await?
    } else {
        read_page(&client, url, params["query"].as_str().unwrap_or("")).await?
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn full_readable_body_preserves_late_sections_that_legacy_excerpt_omits() {
        let body = format!(
            "{}\nEND_ORIGINAL_SECTION",
            "Original documentation section.\n".repeat(1500)
        );
        let page = crate::agent::pages::page_from_text(&body, "https://example.com", "Docs", "");
        assert!(!page.source.excerpt.contains("END_ORIGINAL_SECTION"));
        let result = fetch_result(page);
        assert_eq!(result["excerpt"], body);
        assert_eq!(result["truncated"], false);
    }
    #[test]
    fn oversized_body_is_explicitly_truncated_on_utf8_boundary_and_protocol_fits() {
        let body = "中文正文😀".repeat(50000);
        let page = crate::agent::pages::page_from_text(&body, "https://example.com", "Docs", "");
        let result = fetch_result(page);
        assert_eq!(result["truncated"], true);
        assert_eq!(result["originalBytes"], body.len());
        assert!(result["excerpt"].as_str().unwrap().len() <= 512 * 1024);
        assert!(serde_json::to_vec(&result).unwrap().len() < super::super::MAX_FRAME - 4096);
    }
    #[test]
    fn requested_toutiao_channel_enforces_domain_in_actual_query() {
        let (query, domains, requested) =
            search_plan(&json!({"query":"学习模型","channel":"toutiao"})).unwrap();
        assert_eq!(requested, "toutiao");
        assert_eq!(domains, vec!["toutiao.com"]);
        assert!(query.contains("site:toutiao.com"));
        assert!(search_plan(&json!({"query":"x","domains":["bad domain"]})).is_err());
    }
    #[test]
    fn search_provenance_names_actual_provider_and_does_not_claim_direct_baidu_or_toutiao() {
        let report = search_result(
            SearchCandidates {
                links: vec![("Docs".into(), "https://example.com/docs".into())],
                provider: Some("bing"),
                fallback: true,
                reason: Some("duckduckgo: HTTP 429".into()),
            },
            "baidu",
            &[],
            8,
        );
        assert_eq!(report["requestedChannel"], "baidu");
        assert_eq!(report["actualProvider"], "bing");
        assert_eq!(report["degraded"], true);
        assert!(
            report["reason"]
                .as_str()
                .unwrap()
                .contains("未配置 baidu 直连")
        );
        assert!(report["reason"].as_str().unwrap().contains("429"));
        let report = search_result(
            SearchCandidates {
                links: vec![
                    ("Wrong".into(), "https://example.com/docs".into()),
                    ("Article".into(), "https://www.toutiao.com/article/1".into()),
                ],
                provider: Some("duckduckgo"),
                fallback: false,
                reason: None,
            },
            "toutiao",
            &["toutiao.com".into()],
            8,
        );
        assert_eq!(report["actualProvider"], "duckduckgo");
        assert_eq!(report["degraded"], true);
        assert_eq!(report["results"].as_array().unwrap().len(), 1);
        let report = search_result(
            SearchCandidates {
                links: vec![],
                provider: None,
                fallback: true,
                reason: Some("all engines failed".into()),
            },
            "web",
            &[],
            8,
        );
        assert!(report["actualProvider"].is_null());
        assert_eq!(report["degraded"], true);
        assert_eq!(report["reason"], "all engines failed");
    }
    #[test]
    fn json_escaping_budget_reduces_body_and_marks_partial_without_invalid_utf8() {
        let body = "\0".repeat(400000);
        let result = fetch_result(crate::agent::pages::page_from_text(
            &body,
            "https://example.com",
            "Docs",
            "",
        ));
        assert_eq!(result["truncated"], true);
        assert_eq!(result["originalBytes"], 400000);
        assert!(serde_json::to_vec(&result).unwrap().len() < super::super::MAX_FRAME - 4096);
    }
    #[test]
    fn github_original_body_is_not_replaced_by_legacy_excerpt_and_login_gate_returns_no_body() {
        use base64::Engine;
        let body = format!(
            "{}\nGITHUB_FULL_END",
            "Repository original section.\n".repeat(1000)
        );
        let page=crate::agent::pages::github_page(&json!({"encoding":"base64","content":base64::engine::general_purpose::STANDARD.encode(body.as_bytes()),"name":"README.md","html_url":"https://github.com/example/repo/blob/main/README.md"}),"https://github.com/example/repo","").unwrap();
        assert_eq!(fetch_result(page)["excerpt"], body);
        let page = crate::agent::pages::page_from_text(
            "<html><article>点击登录查看完整内容</article></html>",
            "https://example.com",
            "Restricted",
            "",
        );
        let report = fetch_result(page);
        assert_eq!(report["excerpt"], "");
        assert!(report["notice"].is_string());
    }
}
