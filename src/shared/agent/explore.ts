import { invoke } from '@tauri-apps/api/core';
import { requestAgent } from './client';
import type { ProgressEvent } from './progress';
import type { ExploreConfiguration, ExploreInput, ExploreResult } from './exploreContracts';

export const exploreAgent = {
  run: (input: ExploreInput, signal: AbortSignal, progress: (event: ProgressEvent) => void) =>
    requestAgent<ExploreResult>('explore_run', { input: { ...input, output: 'study_document' } }, { signal, cancelCommand: 'explore_cancel', progress }),
  configuration: (action = 'get', payload?: Record<string, unknown>) =>
    requestAgent<ExploreConfiguration>('explore_config', { action, payload: payload ?? {} }),
  proposeWorkflow: (instruction: string, modelId: string) =>
    requestAgent<{ text: string; summary?: string }>('explore_config', { action: 'workflow.propose', payload: { instruction, modelId } }),
  pickSkill: (directory: boolean) => invoke<string | null>('explore_pick_skill', { directory }),
  acknowledge: (sessionId: string, runId: string, turnId: string) =>
    requestAgent<{ acknowledged: boolean }>('explore_config', { action: 'run.ack', payload: { sessionId, runId, turnId } }),
};
