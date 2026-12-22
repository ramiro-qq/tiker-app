use super::{MAX_SITE_QUEUE, public_url, site_scope_contains, site_url_key};
use crate::agent::pages::is_site_link;
use reqwest::Url;
use std::{collections::HashSet, future::Future, time::Duration};

const MAX_MAPS: usize = 6;

pub(super) async fn discover<F, Fut>(root: &Url, mut load: F) -> (Vec<String>, bool)
where
    F: FnMut(Url) -> Fut,
    Fut: Future<Output = Result<(String, Url), String>>,
{
    if root.host_str() == Some("github.com") {
        return (vec![], false);
    }
    let mut maps = Vec::new();
    let mut pages = Vec::new();
    let mut seen = HashSet::from([site_url_key(root)]);
    let mut limited = false;
    let mut add_map = |maps: &mut Vec<Url>, mut url: Url| {
        url.set_fragment(None);
        if site_scope_contains(root, &url) && !maps.contains(&url) {
            if maps.len() < MAX_MAPS {
                maps.push(url);
            } else {
                limited = true;
            }
        }
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    if let Ok(Ok((robots, resolved))) = tokio::time::timeout(
        Duration::from_secs(3),
        load(root.join("/robots.txt").unwrap()),
    )
    .await
        && site_scope_contains(root, &resolved)
    {
        for line in robots.lines() {
            if let Some((key, value)) = line.split_once(':')
                && key.trim().eq_ignore_ascii_case("sitemap")
                && let Ok(url) = public_url(value.split('#').next().unwrap().trim())
            {
                add_map(&mut maps, url);
            }
        }
    }
    if maps.is_empty() {
        add_map(&mut maps, root.join("/sitemap.xml").unwrap());
    }
    let mut index = 0;
    while let Some(map) = maps.get(index).cloned() {
        index += 1;
        let Ok(result) = tokio::time::timeout_at(deadline, load(map)).await else {
            return (pages, true);
        };
        let Ok((xml, resolved)) = result else {
            continue;
        };
        if !site_scope_contains(root, &resolved) {
            continue;
        }
        let options = roxmltree::ParsingOptions {
            nodes_limit: 150_000,
            ..Default::default()
        };
        let Ok(doc) = roxmltree::Document::parse_with_options(&xml, options) else {
            continue;
        };
        let container = doc.root_element();
        let entry = match container.tag_name().name() {
            "urlset" => "url",
            "sitemapindex" => "sitemap",
            _ => continue,
        };
        let matches = |node: &roxmltree::Node, name: &str| {
            node.is_element()
                && node.tag_name().name() == name
                && node.tag_name().namespace() == container.tag_name().namespace()
        };
        for item in container.children().filter(|node| matches(node, entry)) {
            let Some(loc) = item
                .children()
                .find(|node| matches(node, "loc"))
                .and_then(|node| node.text())
            else {
                continue;
            };
            let Ok(url) = public_url(loc.trim()) else {
                continue;
            };
            if entry == "sitemap" {
                add_map(&mut maps, url);
            } else if site_scope_contains(root, &url) && is_site_link(&url) {
                let key = site_url_key(&url);
                if seen.insert(key.clone()) {
                    if pages.len() == MAX_SITE_QUEUE {
                        return (pages, true);
                    }
                    pages.push(url.into());
                }
            }
        }
    }
    (pages, limited)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn follows_declared_index_without_cycles_or_external_links() {
        let root = public_url("https://docs.example.org/start").unwrap();
        let result = discover(&root, |url| async move {
            let body = match url.path() {
                "/robots.txt" => "Sitemap: https://docs.example.org/index.xml\nSitemap: https://other.example.org/bad.xml",
                "/index.xml" => "<sitemapindex><sitemap><loc>https://docs.example.org/index.xml</loc></sitemap><sitemap><loc>https://docs.example.org/pages.xml</loc></sitemap></sitemapindex>",
                "/pages.xml" => r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="urn:image">
                    <url><image:loc>https://docs.example.org/no</image:loc><loc>https://docs.example.org/deep?a=1&amp;b=2</loc></url>
                    <url><loc><![CDATA[https://docs.example.org/deep?a=1&b=2#intro]]></loc></url>
                    <url><loc>https://docs.example.org/login</loc></url><url><loc>https://other.example.org/page</loc></url></urlset>"#,
                _ => panic!("意外请求：{url}"),
            };
            Ok((body.into(), url))
        }).await;
        assert_eq!(
            result,
            (vec!["https://docs.example.org/deep?a=1&b=2".into()], false)
        );
    }
}
