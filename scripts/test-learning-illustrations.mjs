import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const session = `learning-illustrations-${process.pid}`;
function browser(...args) {
  const result = spawnSync('agent-browser', ['--session', session, ...args], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout;
}
test('real raster images larger than the former limit survive safe Markdown rendering', () => {
  try {
    browser('open', process.env.READER_TEST_URL || 'http://127.0.0.1:1420/');
    browser('wait', '.app-navigation');
    const result = JSON.parse(browser('eval', `(async () => {
      const { materialHtml } = await import('/src/features/learning/materialHtml.ts');
      const canvas = document.createElement('canvas');
      canvas.width = 512; canvas.height = 512;
      const ctx = canvas.getContext('2d');
      const pixels = ctx.createImageData(512, 512);
      let seed = 42;
      for (let i = 0; i < pixels.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels.data[i] = seed & 255; pixels.data[i+1] = (seed >>> 8) & 255;
        pixels.data[i+2] = (seed >>> 16) & 255; pixels.data[i+3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      const src = canvas.toDataURL('image/png');
      const host = document.createElement('div');
      host.innerHTML = materialHtml('# 教材\\n\\n正文完整保留。\\n\\n![真实 PNG](' + src + ')\\n\\n<img src="https://tracker.test/image.png" onerror="alert(1)">');
      document.body.append(host);
      const image = host.querySelector('img');
      await image.decode();
      const oversized = materialHtml('![过大](data:image/png;base64,' + 'A'.repeat(14 * 1024 * 1024) + ')');
      const markdown = '# 归档材料\\n\\n' + ('![PNG](' + src + ')\\n\\n').repeat(3);
      const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
      const worker = new Worker('/src/features/preview/engines/content.worker.ts?worker_file&type=module', { type: 'module' });
      const archived = await new Promise((resolve, reject) => {
        worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data);
        worker.onerror = reject;
        worker.postMessage({ kind: 'markdown', url });
      });
      worker.terminate(); URL.revokeObjectURL(url);
      const result = { archiveSize: markdown.length, archiveTruncated: archived.truncated, archiveImages: (archived.html.match(/<img/g) || []).length, size: src.length, width: image.naturalWidth, images: host.querySelectorAll('img').length,
        unsafe: !!host.querySelector('[onerror],img[src^="http"]'), text: host.textContent.includes('正文完整保留'), oversizedRemoved: !oversized.includes('<img') };
      host.remove(); return result;
    })()`));
    assert.ok(result.size > 100_000);
    assert.ok(result.archiveSize > 2 * 1024 * 1024);
    assert.equal(result.archiveTruncated, false);
    assert.equal(result.archiveImages, 3);
    assert.equal(result.width, 512);
    assert.equal(result.images, 1);
    assert.equal(result.unsafe, false);
    assert.equal(result.text, true);
    assert.equal(result.oversizedRemoved, true);
  } finally { browser('close'); }
});

test('Mermaid flowcharts and architectures render in material and archived previews', () => {
  try {
    browser('open', process.env.READER_TEST_URL || 'http://127.0.0.1:1420/');
    browser('wait', '.app-navigation');
    const setup = `(async () => {
      const { newSession } = await import('/src/features/learning/model.ts');
      const session = newSession('Mermaid 图解回归');
      session.status = 'ready';
      const markdown = '# 图解材料\\n\\n## 检索流程\\n先检索，再生成。\\n\\n\`\`\`mermaid\\nflowchart LR\\n A["检索"] --> B["生成"]\\n\`\`\`\\n\\n## 系统架构\\n组件之间传递上下文。\\n\\n\`\`\`mermaid\\nflowchart TD\\n subgraph S["系统"]\\n A["入口"] --> B["检索器"]\\n end\\n B --> C["生成模型"]\\n\`\`\`';
      session.messages = [{ id: 'reply', role: 'assistant', text: '材料已生成。' }];
      session.files = [{ id: 'file', name: 'guide.md', title: '图解材料', markdown, status: 'ready' }];
      localStorage.setItem('tiker.learning.v1', JSON.stringify({ sessions: [session], activeId: session.id }));
      window.mermaidFixtureMarkdown = markdown;
    })()`;
    browser('eval', setup);
    browser('reload'); browser('wait', '.app-navigation');
    browser('click', '.app-navigation [aria-label="探知"]');
    browser('wait', '.tz-card-preview'); browser('click', '.tz-card-preview');
    browser('wait', '--fn', 'document.querySelectorAll("#tz-material-panel .te-diagram-preview svg").length === 2');
    assert.equal(JSON.parse(browser('eval', '!!document.querySelector("#tz-material-panel [role=alert]")')), false);
    const archived = JSON.parse(browser('eval', `(async () => {
      const { createAdapter } = await import('/src/features/preview/engines/markdownAdapter.ts');
      const markdown = '# 归档材料\\n\\n\`\`\`mermaid\\nflowchart LR\\n A["检索"] --> B["生成"]\\n\`\`\`\\n\\n\`\`\`mermaid\\nflowchart TD\\n subgraph S["系统"]\\n A["入口"] --> B["检索器"]\\n end\\n B --> C["生成模型"]\\n\`\`\`\\n\\n\`\`\`mermaid\\nthis is invalid\\n\`\`\`';
      const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
      const host = document.createElement('div'); document.body.append(host);
      const adapter = createAdapter(); const controller = new AbortController();
      await adapter.mount({ element: host, file: { url }, theme: 'light', signal: controller.signal, emit: () => {} });
      const frame = host.querySelector('iframe'); const doc = frame.contentDocument;
      const result = { diagrams: doc.querySelectorAll('svg').length, errors: doc.querySelectorAll('[role=status]').length,
        sourcePreserved: doc.querySelector('code.language-mermaid')?.textContent.includes('this is invalid'),
        scripts: doc.querySelectorAll('script').length, sandbox: frame.getAttribute('sandbox') };
      await adapter.dispose(); host.remove(); URL.revokeObjectURL(url); return result;
    })()`));
    assert.equal(archived.diagrams, 2);
    assert.equal(archived.errors, 1);
    assert.equal(archived.sourcePreserved, true);
    assert.equal(archived.scripts, 0);
    assert.equal(archived.sandbox, 'allow-same-origin');
    browser('click', '.tz-close-preview');
    browser('click', '.tz-card-archive'); browser('wait', '.tz-archive-dialog[open]');
    assert.equal(JSON.parse(browser('eval', 'getComputedStyle(document.activeElement).outlineStyle')), 'none');
    assert.equal(JSON.parse(browser('eval', 'getComputedStyle(document.activeElement).boxShadow')), 'none');
    browser('focus', '[aria-label="关闭材料归档"]'); browser('press', 'Tab');
    assert.equal(JSON.parse(browser('eval', 'getComputedStyle(document.activeElement).outlineStyle')), 'none');
    assert.equal(JSON.parse(browser('eval', 'getComputedStyle(document.activeElement).boxShadow')), 'none');
    browser('press', 'Escape');
  } finally { browser('close'); }
});
