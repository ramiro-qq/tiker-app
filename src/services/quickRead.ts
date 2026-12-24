import { requestAgent } from '../shared/agent/client';
import type { AgentCallOptions } from '../shared/agent/transport';
export type QuickReadScope = 'page' | 'site';
export interface ArticleSummary {
  title: string;
  sourceUrl: string | null;
  markdown: string;
  characters: number;
  pages?: number;
}
export function analyzeArticle(text: string, modelId: string, scope: QuickReadScope, preferences: Record<string,string>, options: AgentCallOptions): Promise<ArticleSummary> {
  return requestAgent('quick_read_analyze', { text, modelId, scope, preferences }, { ...options, cancelCommand: 'quick_read_cancel' });
}
