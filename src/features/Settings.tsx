import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderOpen, FolderSync, Info, Keyboard, Palette, SlidersHorizontal, Cpu } from 'lucide-react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { fontSizeOptions, type FontSizeMode } from '../config/typography';
import type { AppConfig, ThemeMode } from '../config/appConfig';
import ModelSettings from './ModelSettings';
import './Settings.css';

const sections = [
  { label: '通用', id: 'general', icon: SlidersHorizontal },
  { label: '外观', id: 'appearance', icon: Palette },
  { label: '快捷键', id: 'shortcuts', icon: Keyboard },
  { label: '模型配置', id: 'models', icon: Cpu },
  { label: '关于', id: 'about', icon: Info },
];
const themes = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
] as const;

function Options<T extends string>({ label, options, selected, onChange }: {
  label: string; options: readonly { value: T; label: string }[]; selected: T; onChange: (value: T) => void;
}) {
  return <div className="st-options" role="radiogroup" aria-label={label}>
    {options.map(({ value, label }, index) => <button key={value} role="radio" aria-checked={selected === value}
      tabIndex={selected === value ? 0 : -1} onClick={() => onChange(value)} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const next = (index + direction + options.length) % options.length;
        onChange(options[next].value);
        (event.currentTarget.parentElement?.children[next] as HTMLButtonElement)?.focus();
      }}>{label}</button>)}
  </div>;
}

export default function Settings({ config, onConfigChange, fontSize, onFontSizeChange }: {
  config: AppConfig;
  onConfigChange: (change: (current: AppConfig) => AppConfig) => Promise<void>;
  fontSize: FontSizeMode;
  onFontSizeChange: (mode: FontSizeMode) => void;
}) {
  const [anchor, setAnchor] = useState('general');
  const [notice, setNotice] = useState('');
  const [choosingWorkspace, setChoosingWorkspace] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const notificationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (notificationTimer.current) clearTimeout(notificationTimer.current); }, []);
  const notify = (message: string) => {
    setNotice(message);
    if (notificationTimer.current) clearTimeout(notificationTimer.current);
    notificationTimer.current = setTimeout(() => setNotice(''), 3000);
  };
  const changeWorkspace = async () => {
    if (!isTauri()) { notify('请在桌面应用中选择资料库目录'); return; }
    setChoosingWorkspace(true);
    try {
      const path = await invoke<string | null>('pick_workspace_directory');
      if (path) await onConfigChange(current => ({
        ...current,
        workspace: { ...current.workspace, currentPath: path, recentPaths: [...new Set([path, ...current.workspace.recentPaths])] },
      }));
    } catch (error) { notify(`无法更换目录：${String(error)}`); }
    finally { setChoosingWorkspace(false); }
  };
  const openWorkspace = async () => {
    if (!isTauri()) { notify('请在桌面应用中打开资料库目录'); return; }
    try { await invoke('open_workspace_directory'); }
    catch (error) { notify(`无法打开资料库目录：${String(error)}`); }
  };
  const jump = (id: string) => {
    setAnchor(id);
    const container = scroller.current;
    const target = container?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    if (target && container) container.scrollTo({ top: id === 'general' ? 0 : target.offsetTop - 16 });
  };
  return <section className="st-settings" data-theme={config.app.theme} aria-label="设置">
    <header className="st-page-path">Tiker / 设置</header>
    <div className="st-canvas">
      <nav className="st-navigation" aria-label="设置分组">
        {sections.map(({ id, label, icon: Icon }) => <button key={id} className={anchor === id ? 'st-current' : ''} onClick={() => jump(id)}>
          <Icon size={16} aria-hidden="true"/>{label}
        </button>)}
      </nav>
      <div className="st-scroll" ref={scroller}>
        <main className="st-overview-content">
          <h1 className="st-page-title">设置</h1>
          <section className="st-panel st-general" data-section="general">
            <h2>通用</h2>
            {isTauri() && <>
              <strong>关闭主窗口时</strong>
              <Options<NonNullable<AppConfig['app']['closeAction']>> label="关闭主窗口时" options={[
                { value: 'ask', label: '每次询问' },
                { value: 'tray', label: '最小化到托盘' },
                { value: 'exit', label: '退出 Tiker' },
              ]} selected={config.app.closeAction ?? 'ask'} onChange={closeAction => void onConfigChange(current => ({ ...current, app: { ...current.app, closeAction } }))}/>
            </>}
            <div><strong>本地资料库</strong><p>{config.workspace.currentPath ?? '文稿/tiker'}</p></div>
            <div className="st-library-actions">
              <button className="st-button" onClick={() => void openWorkspace()}><FolderOpen size={16} aria-hidden="true"/>打开目录</button>
              <button className="st-button" disabled={choosingWorkspace} onClick={() => void changeWorkspace()}><FolderSync size={16} aria-hidden="true"/>更换目录</button>
            </div>
          </section>
          <section className="st-panel st-appearance" data-section="appearance">
            <h2>外观</h2>
            <strong>主题</strong>
            <Options<ThemeMode> label="主题" options={themes} selected={config.app.theme} onChange={theme => void onConfigChange(current => ({ ...current, app: { ...current.app, theme } }))}/>
            <strong>字号</strong>
            <Options label="应用字号" options={fontSizeOptions} selected={fontSize} onChange={onFontSizeChange}/>
          </section>
          <section className="st-panel st-shortcuts" data-section="shortcuts">
            <h2>快捷键</h2>
            <p>打开全局搜索<kbd>⌘ {config.shortcuts.search.toUpperCase()}</kbd></p>
            <p>保存当前文档<kbd>⌘ {config.shortcuts.save.toUpperCase()}</kbd></p>
            <p>关闭弹框<kbd>Esc</kbd></p>
          </section>
          <ModelSettings />
          <section className="st-panel st-about" data-section="about"><h2>关于</h2><p>阅读、剪藏与写作空间 · v{__APP_VERSION__}</p></section>
        </main>
      </div>
    </div>
    {notice && createPortal(<div className="st-notice" role="status">{notice}</div>, document.body)}
  </section>;
}
