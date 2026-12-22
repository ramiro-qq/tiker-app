import { invoke, isTauri } from '@tauri-apps/api/core';
import { uniqueTitle, type Kind, type LibraryNode } from '../features/library/model';
import { encodeWhiteboardContent, sceneFromExcalidrawFile } from '../features/whiteboard/snapshot.ts';

export interface ImportedFile { name: string; data: string }

const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
const MARKDOWN = /\.(md|markdown)$/i;
const TEXT = /\.txt$/i;
const TABLE = /\.(xlsx|csv|tsv)$/i;
const PDF = /\.pdf$/i;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const WHITEBOARD = /\.excalidraw$/i;

export function importKind(name: string): Kind | null {
  if (MARKDOWN.test(name) || TEXT.test(name)) return 'doc';
  if (TABLE.test(name)) return 'table';
  if (WHITEBOARD.test(name)) return 'whiteboard';
  if (PDF.test(name)) return 'pdf';
  if (IMAGE.test(name)) return 'image';
  return null;
}

function importMime(name: string): string {
  if (PDF.test(name)) return 'application/pdf';
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as Record<string, string>)[ext] || 'application/octet-stream';
}

export function base64Bytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function decodeImportText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('gb18030').decode(bytes); }
}

function plainTextHtml(text: string): string {
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return escaped.split(/\r?\n/).map(line => `<p>${line || '<br>'}</p>`).join('');
}

export async function markdownDocument(text: string): Promise<{ content: string; markdown: string }> {
  const { materialHtml } = await import('../features/learning/materialHtml');
  return { content: materialHtml(text), markdown: text };
}

export async function buildImportedNode(nodes: LibraryNode[], parentId: string | null, file: ImportedFile): Promise<LibraryNode> {
  const kind = importKind(file.name);
  if (!kind) throw new Error('暂不支持导入此格式，可导入 Markdown、TXT、表格、PDF、图片和白板文件（.excalidraw）。');
  const base = { id: crypto.randomUUID(), parentId, kind, title: uniqueTitle(nodes, parentId, file.name), tags: [] as string[], favorite: false, updatedAt: Date.now(), visitedAt: Date.now() };
  if (kind === 'doc') {
    const text = decodeImportText(base64Bytes(file.data));
    if (MARKDOWN.test(file.name)) return { ...base, ...(await markdownDocument(text)) };
    return { ...base, content: plainTextHtml(text) };
  }
  if (kind === 'table') {
    let content: string;
    if (/\.xlsx$/i.test(file.name)) content = 'xlsx:' + file.data;
    else {
      const { loadWorkbook, serializeWorkbook, toBase64 } = await import('../features/spreadsheet/workbook');
      const book = await loadWorkbook(base64Bytes(file.data), file.name);
      content = 'xlsx:' + toBase64(await serializeWorkbook(book));
    }
    return { ...base, content };
  }
  if (kind === 'whiteboard') {
    const scene = sceneFromExcalidrawFile(decodeImportText(base64Bytes(file.data)));
    return { ...base, content: encodeWhiteboardContent(JSON.stringify(scene)) };
  }
  return { ...base, content: `data:${importMime(file.name)};base64,${file.data}` };
}

export async function pickImportFile(): Promise<ImportedFile | null> {
  if (!isTauri()) throw new Error('请使用文件选择框导入文件。');
  return invoke<ImportedFile | null>('pick_import_file');
}

export async function readBrowserImportFile(file: File): Promise<ImportedFile> {
  if (file.size > MAX_IMPORT_BYTES) throw new Error('文件超过 50 MiB 导入限制。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { name: file.name, data: btoa(binary) };
}
