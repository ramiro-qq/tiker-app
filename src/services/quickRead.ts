import { requestAgent } from '../shared/agent/client';
import type { AgentCallOptions } from '../shared/agent/transport';
export interface ArticleSummary {
  title: string;
  sourceUrl: string | null;
  markdown: string;
  characters: number;
}
export function analyzeArticle(text: string, modelId: string, options: AgentCallOptions): Promise<ArticleSummary> {
  return requestAgent('quick_read_analyze', { text, modelId }, { ...options, cancelCommand: 'quick_read_cancel' });
}
