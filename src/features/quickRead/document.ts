import { marked } from 'marked';
import type { ArticleSummary } from '../../services/quickRead';

export function parseArticleMarkdown(markdown: string) {
  const renderer = new marked.Renderer();
  renderer.html = () => '';
  return marked.parse(markdown, { async: false, renderer });
}

export function isSafeFlowchart(source: string) {
  return /^\s*(?:flowchart|graph)\s+(?:TD|TB|LR|RL|BT)\b/i.test(source)
    && !/%%|[<>]?(?:javascript|data|https?):|<[^-]|@\{|\b(?:click|style|classDef|linkStyle|href|callback)\b/i.test(source);
}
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
  const document={...summary,title,name};
  return Object.defineProperty(document,'file',{enumerable:false,get:()=>new File([document.markdown],name,{type:'text/markdown;charset=utf-8'})}) as ArticleDocument;
}
export function conversationWidth(width: number, available: number): number {
  return Math.max(360, Math.min(width, Math.max(360, available - 400)));
}
