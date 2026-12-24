use crate::agent::pages::{Page, read_site_page};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(10 * 60);
const MAX_PAGES: usize = 256;
const MAX_BYTES: usize = 16 * 1024 * 1024;

struct Entry {
    url: String,
    saved: Instant,
    bytes: usize,
    page: Arc<Page>,
}

#[derive(Default)]
pub(super) struct PageCache {
    entries: Mutex<VecDeque<Entry>>,
}

impl PageCache {
    pub(super) async fn read(
        &self,
        client: &reqwest::Client,
        url: &str,
    ) -> Result<(Page, bool), String> {
        if let Some(page) = self.get(url) {
            return Ok(((*page).clone(), true));
        }
        let page = read_site_page(client, url).await?;
        self.insert(url, &page);
        Ok((page, false))
    }

    fn get(&self, url: &str) -> Option<Arc<Page>> {
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|e| e.saved.elapsed() < TTL);
        let index = entries.iter().position(|e| e.url == url)?;
        let entry = entries.remove(index)?;
        let hit = entry.page.clone();
        entries.push_back(entry);
        Some(hit)
    }

    fn insert(&self, url: &str, page: &Page) {
        if page.notice.is_some() || page.body.trim().chars().nth(79).is_none() {
            return;
        }
        let source = &page.source;
        let bytes = url.len()
            + page.body.len()
            + source.title.len()
            + source.url.len()
            + source.excerpt.len()
            + source.origin_url.as_ref().map_or(0, String::len)
            + size_of_val(page.links.as_slice())
            + size_of_val(page.all_links.as_slice())
            + page
                .links
                .iter()
                .map(|(a, b)| a.len() + b.len())
                .sum::<usize>()
            + page.all_links.iter().map(String::len).sum::<usize>();
        if bytes > MAX_BYTES {
            return;
        }
        let page = Arc::new(page.clone());
        let url = url.to_owned();
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|e| e.url != url && e.saved.elapsed() < TTL);
        let mut total = bytes + entries.iter().map(|e| e.bytes).sum::<usize>();
        while entries.len() >= MAX_PAGES || total > MAX_BYTES {
            total -= entries.pop_front().unwrap().bytes;
        }
        entries.push_back(Entry {
            url,
            saved: Instant::now(),
            bytes,
            page,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::contracts::Source;

    fn article() -> Page {
        Page {
            body: "文".repeat(80),
            original_bytes: 240,
            truncated: false,
            source: Source {
                title: "标题".into(),
                url: "https://example.org/".into(),
                excerpt: String::new(),
                origin_url: None,
            },
            links: vec![],
            links_limited: false,
            all_links: vec!["https://example.org/next".into()],
            notice: None,
        }
    }

    #[tokio::test]
    async fn hit_preserves_body_and_links_until_expiry() {
        let cache = PageCache::default();
        let page = article();
        cache.insert("key", &page);
        let client = reqwest::Client::new();
        let (hit, cached) = cache.read(&client, "key").await.unwrap();
        assert!(cached);
        assert_eq!(hit.body, page.body);
        assert_eq!(hit.all_links, page.all_links);
        cache.entries.lock().unwrap()[0].saved -= TTL;
        assert!(cache.read(&client, "key").await.is_err());
        assert!(cache.get("key").is_none());
    }

    #[test]
    fn skips_unreadable_pages() {
        let cache = PageCache::default();
        let mut page = article();
        page.notice = Some("不可读".into());
        cache.insert("notice", &page);
        page.notice = None;
        page.body.pop();
        cache.insert("short", &page);
        assert!(cache.entries.lock().unwrap().is_empty());
    }

    #[test]
    fn evicts_oldest_by_count_and_link_bytes() {
        let cache = PageCache::default();
        let mut page = article();
        for i in 0..=MAX_PAGES {
            cache.insert(&i.to_string(), &page);
        }
        assert!(cache.get("0").is_none());
        assert!(cache.get("1").is_some());
        page.all_links.push("x".repeat(MAX_BYTES / 2));
        cache.insert("a", &page);
        cache.insert("b", &page);
        assert!(cache.get("a").is_none());
        assert!(cache.get("b").is_some());
    }
}
