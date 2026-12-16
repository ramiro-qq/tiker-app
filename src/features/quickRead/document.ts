import type { ArticleSummary } from '../../services/quickRead';
export interface ArticleDocument extends ArticleSummary { name: string; file: File }
export function splitQuickRead(text: string) {
  const output = text.trimStart();
  const prefix = '分析摘要：';
  if (prefix.startsWith(output)) return { analysis: '', markdown: '' };
  const match = output.match(/^分析摘要[:：]([^\n]*)\n?/);
  if (!match) return { analysis: '', markdown: output };
  return { analysis: match[1].trim(), markdown: output.slice(match[0].length).trimStart() };
}
export function createArticleDocument(summary: ArticleSummary): ArticleDocument {
  if (!summary.markdown.trim()) throw new Error('模型未返回完整文章内容，请重试。');
  const title = summary.markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() || summary.title;
  const name = `${title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').slice(0, 80) || '文章快读'}.md`;
  return { ...summary, title, name, file: new File([summary.markdown], name, {type:'text/markdown;charset=utf-8'}) };
}
export function conversationWidth(width: number, available: number): number {
  return Math.max(360, Math.min(width, Math.max(360, available - 400)));
}
