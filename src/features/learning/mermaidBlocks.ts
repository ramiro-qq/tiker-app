import DOMPurify from 'dompurify';
import { loadMermaid } from '../editor/mermaid';

// Render in the parent application; the document iframe keeps scripts disabled.
export async function renderMermaidBlocks(root: HTMLElement, signal: AbortSignal): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre > code.language-mermaid'));
  if (!blocks.length || signal.aborted) return;
  for (const code of blocks) {
    if (signal.aborted) return;
    const pre = code.parentElement;
    if (!pre) continue;
    try {
      const source = code.textContent ?? '';
      if (source.length > 6000) throw new Error('Diagram too large');
      const mermaid = await loadMermaid();
      if (signal.aborted) return;
      const { svg } = await mermaid.render(`archive-diagram-${crypto.randomUUID()}`, source);
      if (signal.aborted) return;
      const figure = root.ownerDocument.createElement('div');
      figure.setAttribute('role', 'img');
      figure.setAttribute('aria-label', 'Mermaid 图解');
      figure.innerHTML = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['foreignObject', 'a', 'image', 'use'],
      });
      pre.replaceWith(figure);
    } catch {
      if (signal.aborted) return;
      const message = root.ownerDocument.createElement('p');
      message.textContent = '图解暂时无法渲染，已保留 Mermaid 源码。';
      message.setAttribute('role', 'status');
      pre.before(message);
    }
  }
}
