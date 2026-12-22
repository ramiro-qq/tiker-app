import { useLayoutEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, PanelRightClose } from 'lucide-react';

export default function PreviewControls({ visible, onCollapse, collapseClass = '' }: { visible: boolean; onCollapse: () => void; collapseClass?: string }) {
  const toggle = useRef<HTMLButtonElement>(null);
  const [full, setFull] = useState(false);
  useLayoutEffect(() => {
    if (!full) return;
    if (!visible) { setFull(false); return; }
    const panel = toggle.current!.closest<HTMLElement>('.workspace-preview')!;
    panel.classList.add('is-fullscreen');
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      setFull(false);
      toggle.current?.focus({ preventScroll: true });
    }
    window.addEventListener('keydown', escape, true);
    return () => {
      panel.classList.remove('is-fullscreen');
      window.removeEventListener('keydown', escape, true);
    };
  }, [full, visible]);

  const label = full ? '退出全屏' : '全屏预览';
  return <>
    <button type="button" ref={toggle} className="preview-control" aria-label={label} title={full ? '退出全屏 (Esc)' : label} onClick={() => setFull(!full)}>
      {full ? <Minimize2 size={17}/> : <Maximize2 size={17}/>}
    </button>
    {!full && <button type="button" className={`preview-control ${collapseClass}`} aria-label="收起预览" title="收起预览" onClick={onCollapse}><PanelRightClose size={18}/></button>}
  </>;
}
