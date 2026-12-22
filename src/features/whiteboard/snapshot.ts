import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { AppState, BinaryFiles } from '@excalidraw/excalidraw/types';

export const WHITEBOARD_PREFIX = 'excalidraw:';

export type WhiteboardScene = {
  type: 'excalidraw';
  version: number;
  source?: string;
  elements: ExcalidrawElement[];
  appState: Partial<AppState>;
  files: BinaryFiles;
};

function normalizeScene(parsed: unknown): WhiteboardScene {
  if (!parsed || typeof parsed !== 'object') throw new Error('白板文件格式无效。');
  const data = parsed as { type?: unknown; version?: unknown; source?: unknown; elements?: unknown; appState?: unknown; files?: unknown };
  if (!Array.isArray(data.elements)) throw new Error('不是有效的 Excalidraw 白板文件。');
  return {
    type: 'excalidraw',
    version: typeof data.version === 'number' ? data.version : 2,
    source: typeof data.source === 'string' ? data.source : 'tiker',
    elements: data.elements as ExcalidrawElement[],
    appState: data.appState && typeof data.appState === 'object' ? data.appState as Partial<AppState> : {},
    files: data.files && typeof data.files === 'object' ? data.files as BinaryFiles : {},
  };
}

export function encodeWhiteboardContent(sceneJson: string): string {
  return WHITEBOARD_PREFIX + sceneJson;
}

export function decodeWhiteboardScene(content: string): WhiteboardScene | undefined {
  if (!content.startsWith(WHITEBOARD_PREFIX)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(content.slice(WHITEBOARD_PREFIX.length)); }
  catch { throw new Error('白板内容已损坏，无法解析。'); }
  return normalizeScene(parsed);
}

export function sceneFromExcalidrawFile(text: string): WhiteboardScene {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new Error('白板文件不是有效的 JSON。'); }
  return normalizeScene(parsed);
}

export function whiteboardText(content: string): string {
  if (!content) return '';
  let parsed: unknown;
  try { parsed = JSON.parse(content.startsWith(WHITEBOARD_PREFIX) ? content.slice(WHITEBOARD_PREFIX.length) : content); }
  catch { return ''; }
  const elements = (parsed as { elements?: unknown })?.elements;
  if (!Array.isArray(elements)) return '';
  const parts: string[] = [];
  for (const element of elements) {
    if (!element || typeof element !== 'object') continue;
    const el = element as { type?: unknown; text?: unknown };
    if (el.type === 'text' && typeof el.text === 'string' && el.text.trim()) parts.push(el.text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
