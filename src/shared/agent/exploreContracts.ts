import type { AgentMaterial, AgentMessage, Source } from './contracts';

export interface LearningProfile { prompt: string }
export interface ExploreInput {
  learningProfile?: LearningProfile;
  sessionId: string; text: string; topic: string; messages: AgentMessage[];
  modelId: string; sourceUrls?: string[]; previousFiles?: AgentMaterial[];
  expectedLibraryId?: string;
  turnId?: string;
}
export interface ExploreResult {
  document?: boolean;
  status: 'ready' | 'clarify' | 'outside' | 'needs_sources';
  title: string; reply: string; files: AgentMaterial[]; sources: Source[];
  primaryTagId?: string; skillIds?: string[]; runId?: string; sourceUrls?: string[];
  workflowVersion?: number | string;
  publicationReceipt?: { id: string; state: string }; turnId?: string;
}
export interface LearningSkill {
  id: string; name?: string; description?: string; version: string; kind: string;
  tags: string[]; enabled: boolean; builtin?: boolean; compatible?: boolean;
  compatibilityError?: string; text?: string;
}
export interface KnowledgeTag { id: string; label: string; parentId?: string; aliases?: string[]; deleted?: boolean; }
export interface ExploreMemoryEntry { id: string; problem: string; rule: string; tagIds: string[]; status: 'enabled' | 'disabled'; createdAt: string; basis: string; }
export interface ExploreConfiguration {
  skills: LearningSkill[]; tags: KnowledgeTag[];
  inspectedSkill?: LearningSkill;
  workflow: { text: string; initial: string; revision: number | string; error?: string };
  memory: { text: string; revision: number | string; bytes: number; entries: ExploreMemoryEntry[]; error?: string };
}
