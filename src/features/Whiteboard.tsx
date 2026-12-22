import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Download, PanelLeftClose, Save } from 'lucide-react';
import './whiteboard/assets';
import { Excalidraw } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { AppState, BinaryFiles, ExcalidrawInitialDataState } from '@excalidraw/excalidraw/types';
import type { LibraryNode } from './library/model';
import { closeFile, openFile } from '../services/files';
import { WHITEBOARD_PREFIX, decodeWhiteboardScene, encodeWhiteboardContent, sceneFromExcalidrawFile, type WhiteboardScene } from './whiteboard/snapshot';
import './Whiteboard.css';

type SceneState = { elements: readonly ExcalidrawElement[]; appState: Partial<AppState>; files: BinaryFiles };
const emptyScene = (): SceneState => ({ elements: [], appState: {}, files: {} });

function serializeScene(state: SceneState): string {
  const appState: Partial<AppState> = {
    viewBackgroundColor: state.appState.viewBackgroundColor,
    gridSize: state.appState.gridSize,
    gridModeEnabled: state.appState.gridModeEnabled,
  };
  return JSON.stringify({ type: 'excalidraw', version: 2, source: 'tiker', elements: state.elements, appState, files: state.files });
}

function formatSavedTime(time: number) { return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }); }
type SaveState = 'idle' | 'saving' | 'saved' | 'error';

export default function Whiteboard({ file, onChange, onPersist, onToggleLibrary, saveKey, folderName, darkMode }: {
  file: LibraryNode;
  onChange: (patch: Partial<LibraryNode>) => boolean | void;
  onPersist?: () => Promise<void>;
  onToggleLibrary: () => void;
  saveKey: string;
  folderName: string;
  darkMode: boolean;
}) {
  const patch = useRef(onChange); patch.current = onChange;
  const persistCallback = useRef(onPersist); persistCallback.current = onPersist;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef(false);
  const lastSaved = useRef(file.content);
  const saveQueue = useRef(Promise.resolve());
  const lastPersistError = useRef<unknown>(null);
  const latest = useRef<SceneState>(emptyScene());
  const [initial, setInitial] = useState<{ scene?: WhiteboardScene; error?: string } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(file.title);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        let scene: WhiteboardScene | undefined;
        if (file.content.trim()) {
          if (file.content.startsWith(WHITEBOARD_PREFIX)) scene = decodeWhiteboardScene(file.content);
          else if (file.content.startsWith('tldraw:')) throw new Error('此白板由旧版 tldraw 创建，当前版本已切换为 Excalidraw，无法直接打开。可点击“新建空白画布”重新开始。');
          else scene = sceneFromExcalidrawFile(file.content);
        } else if (file.sourceGrant) {
          const opened = await openFile(file.sourceGrant);
          try {
            const response = await fetch(opened.url);
            if (!response.ok) throw new Error('无法读取白板文件。');
            scene = sceneFromExcalidrawFile(await response.text());
          } finally { await closeFile(opened).catch(() => {}); }
        }
        if (!alive) return;
        if (scene) latest.current = { elements: scene.elements, appState: scene.appState, files: scene.files };
        setInitial({ scene });
      } catch (e) {
        if (alive) setInitial({ error: '无法打开白板：' + (e instanceof Error ? e.message : String(e)) });
      }
    })();
    return () => { alive = false; };
  }, [file.id, loadAttempt]);

  const persist = (state = latest.current) => {
    if (!pending.current) return;
    pending.current = false;
    let content: string;
    try { content = encodeWhiteboardContent(serializeScene(state)); }
    catch (e) {
      pending.current = true;
      lastPersistError.current = e;
      setSaveState('error');
      setError('保存失败：' + String(e) + '。修改已保留，可重试保存。');
      return;
    }
    if (content === lastSaved.current) { setSaveState('saved'); return; }
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        if (patch.current({ content }) === false) throw new Error('资料库写入失败');
        await persistCallback.current?.();
        lastSaved.current = content;
        lastPersistError.current = null;
        setSaveState('saved');
        setSavedAt(Date.now());
      } catch (e) {
        lastPersistError.current = e;
        pending.current = true;
        setSaveState('error');
        setError('保存失败：' + String(e) + '。修改已保留，可重试保存。');
      }
    });
  };

  const scheduleSave = useCallback(() => {
    pending.current = true;
    setSaveState('saving');
    setError('');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => persist(), 500);
  }, []);

  const save = async () => {
    if (timer.current) clearTimeout(timer.current);
    pending.current = true;
    persist();
    await saveQueue.current;
    if (lastPersistError.current) {
      setSaveState('error');
      setError('保存失败：' + String(lastPersistError.current) + '。修改已保留，可重试保存。');
      return;
    }
    setSaveState('saved');
    setSavedAt(Date.now());
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== saveKey.toLowerCase()) return;
      e.preventDefault();
      e.stopPropagation();
      void save();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [saveKey]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    if (pending.current) persist();
  }, []);

  const handleChange = useCallback((elements: readonly ExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
    latest.current = { elements, appState, files };
    scheduleSave();
  }, [scheduleSave]);

  const initialData = useMemo<ExcalidrawInitialDataState>(() => {
    if (!initial?.scene) return { elements: [], appState: {}, files: {} };
    const saved = initial.scene.appState;
    return {
      elements: initial.scene.elements,
      appState: {
        viewBackgroundColor: saved.viewBackgroundColor,
        gridSize: saved.gridSize,
        gridModeEnabled: saved.gridModeEnabled,
      },
      files: initial.scene.files,
      scrollToContent: initial.scene.elements.length > 0,
    };
  }, [initial]);

  const download = () => {
    try {
      const blob = new Blob([serializeScene(latest.current)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = (file.title.trimEnd().replace(/\.(excalidraw|tldr)$/i, '') || '未命名白板') + '.excalidraw';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError('导出失败：' + (e instanceof Error ? e.message : String(e))); }
  };

  const commitTitle = () => {
    const next = titleDraft.trim();
    setTitleEditing(false);
    if (!next || next === file.title) { setTitleDraft(file.title); return; }
    patch.current({ title: next });
    void persistCallback.current?.();
  };

  const startBlank = () => {
    lastSaved.current = '';
    latest.current = emptyScene();
    pending.current = false;
    setError('');
    setSaveState('idle');
    setSavedAt(null);
    patch.current({ content: '' });
    void persistCallback.current?.();
    setInitial({});
  };

  const saveLabel = saveState === 'saving' ? '正在自动保存…' : saveState === 'error' ? '自动保存失败' : savedAt ? `已自动保存 ${formatSavedTime(savedAt)}` : '自动保存已开启';

  if (!initial) return <section className="wb-root" aria-label="白板编辑器"><p className="wb-state" role="status">正在打开白板…</p></section>;
  if (initial.error) return <section className="wb-root" aria-label="白板编辑器"><div className="wb-state" role="alert"><p>{initial.error}</p><div className="wb-state-actions"><button type="button" onClick={() => { setInitial(null); setLoadAttempt(n => n + 1); }}>重新读取</button><button type="button" onClick={startBlank}>新建空白画布</button></div></div></section>;

  return <section className="wb-root" aria-label="白板编辑器">
    <header className="wb-header">
      <button type="button" className="wb-library-toggle" aria-label="切换资料目录" onClick={onToggleLibrary}><PanelLeftClose size={16} /></button>
      <div className="wb-heading">
        {folderName && <><span className="wb-folder">{folderName}</span><ChevronRight size={13} aria-hidden="true" /></>}
        {titleEditing
          ? <input className="wb-title-input" autoFocus aria-label="白板标题" value={titleDraft} onChange={e => setTitleDraft(e.target.value)} onBlur={commitTitle} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitTitle(); } if (e.key === 'Escape') { e.preventDefault(); setTitleDraft(file.title); setTitleEditing(false); } }} />
          : <h1 title="双击编辑标题" onDoubleClick={() => { setTitleDraft(file.title); setTitleEditing(true); }}>{file.title}</h1>}
      </div>
      <div className="wb-actions">
        <span className="wb-save-status" role="status">{saveLabel}</span>
        <button type="button" title="保存白板" aria-label="保存白板" onClick={() => void save()}><Save size={16} /></button>
        <button type="button" title="导出白板" aria-label="导出白板" onClick={download}><Download size={16} /></button>
      </div>
    </header>
    {error && <p className="wb-error" role="alert">{error}<button type="button" onClick={() => { pending.current = true; persist(); }}>重试保存</button></p>}
    <div className="wb-canvas">
      <Excalidraw
        initialData={initialData}
        onChange={handleChange}
        langCode="zh-CN"
        theme={darkMode ? 'dark' : 'light'}
        name={file.title}
        autoFocus
      />
    </div>
  </section>;
}
