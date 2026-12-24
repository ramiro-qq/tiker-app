import type { QuickReadScope } from '../../services/quickRead';

function urlIssue(text: string): string {
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol)) return '仅支持 HTTP 或 HTTPS 文章链接。';
  } catch { return '请输入有效的文章链接。'; }
  return '';
}

export function validateArticleInput(input: string, scope: QuickReadScope = 'page'): string {
  const text = input.trim();
  if (!text) return '请输入文章链接或粘贴文章内容。';
  const isUrl = /^[a-z][a-z\d+.-]*:\/\/\S*$/i.test(text);
  if (scope === 'site') {
    if (!isUrl) return '「整站快读」模式需要粘贴一个网站链接。';
    return urlIssue(text);
  }
  if ([...text].length > 80000) return '文章超过 80,000 字，请分段提交。';
  if (isUrl) return urlIssue(text);
  return '';
}
