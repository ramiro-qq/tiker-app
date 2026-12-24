import test from 'node:test';
import assert from 'node:assert/strict';
import { validateArticleInput } from '../src/features/quickRead/input.ts';

test('accepts article text and a complete public web URL', () => {
  assert.equal(validateArticleInput('一篇介绍番茄种植的文章。'), '');
  assert.equal(validateArticleInput(' https://example.com/article?q=1 '), '');
  assert.equal(validateArticleInput('正文中包含 https://example.com 的引用'), '');
});
test('rejects empty, oversized and unsupported URL input before submitting', () => {
  assert.match(validateArticleInput('  '), /输入/);
  assert.match(validateArticleInput('文'.repeat(80001)), /80,000/);
  assert.match(validateArticleInput('file:///etc/passwd'), /HTTP/);
  assert.match(validateArticleInput('https://'), /有效/);
});
test('site mode only accepts one website link', () => {
  assert.equal(validateArticleInput('https://example.com/docs', 'site'), '');
  assert.match(validateArticleInput('一篇介绍番茄种植的文章。', 'site'), /网站链接/);
  assert.match(validateArticleInput('https://example.com/a 和 https://example.com/b', 'site'), /网站链接/);
  assert.match(validateArticleInput('file:///etc/passwd', 'site'), /HTTP/);
  assert.match(validateArticleInput('https://', 'site'), /有效/);
});

const { createArticleDocument, conversationWidth, splitQuickRead, parseArticleMarkdown, isSafeFlowchart } = await import('../src/features/quickRead/document.ts');
test('技术笔记保留可渲染的流程图、文字说明和下载源码，不接受原始 HTML 注入图解', async () => {
  const source = 'flowchart TD\nA["输入"] --> B{"满足条件？"}\nB -->|是| C["结果"]';
  const markdown = `# 机制\n\n满足条件才输出结果。\n\n\`\`\`mermaid\n${source}\n\`\`\``;
  const html = parseArticleMarkdown(`${markdown}\n\n<pre><code class="language-mermaid">fake</code></pre>`);
  assert.match(html, /满足条件才输出结果/);
  assert.match(html, /<pre><code class="language-mermaid">flowchart TD/);
  assert.doesNotMatch(html, /fake/);
  assert.ok(isSafeFlowchart(source));
  const doc = createArticleDocument({ markdown, title: '机制', sourceUrl: null, characters: 100 });
  assert.equal(await doc.file.text(), markdown);
});
test('不执行非流程图、配置、事件、样式和外部资源', () => {
  for (const source of ['sequenceDiagram', '%%{init: {}}%%\ngraph TD', 'graph TD\nclick A callback', 'graph TD\nstyle A color:red', 'graph TD\nA["<img src=x>"]', 'graph TD\nA@{ img: "https://example.org/" }']) {
    assert.equal(isSafeFlowchart(source), false);
  }
});
test('快读在正文开始前只展示分析摘要，兼容直接输出正文的模型', () => {
  assert.equal(splitQuickRead('分析摘').markdown, '');
  assert.deepEqual(splitQuickRead('分析摘要：教程'), { analysis: '教程', markdown: '' });
  assert.deepEqual(splitQuickRead('分析摘要：教程\r\n\n# 步骤'), { analysis: '教程', markdown: '# 步骤' });
  assert.equal(splitQuickRead('# 文章\n正文').markdown, '# 文章\n正文');
});
test('only complete nonempty results become downloadable Markdown documents', async () => {
  assert.throws(() => createArticleDocument({ markdown: '  ', title: '空文章', sourceUrl: null, characters: 1 }), /完整/);
  const doc = createArticleDocument({markdown: '# 文章主旨\n\n重点内容',title:'粘贴的文章',sourceUrl:null,characters:20});
  assert.equal(doc.name, '文章主旨.md');
  assert.equal(await doc.file.text(), '# 文章主旨\n\n重点内容');
  assert.equal(doc.file.type, 'text/markdown;charset=utf-8');
  const siteDoc = createArticleDocument({markdown: '# 网站快读\n\n全部页面要点',title:'网站',sourceUrl:'https://example.com',characters:120,pages:3});
  assert.equal(siteDoc.pages, 3);
});
test('resizing reserves space for both conversation and article', () => {
  assert.equal(conversationWidth(100, 1200), 360);
  assert.equal(conversationWidth(1000, 1200), 800);
  assert.equal(conversationWidth(520, 1200), 520);
});

const { encodeSessions, decodeSessions } = await import('../src/features/quickRead/sessions.ts');
test('saved conversations restore downloadable documents and interrupt unfinished turns', async () => {
  const document = createArticleDocument({ markdown: '# 已保存的文章\n\n要点', title: '文章', sourceUrl: 'https://example.com', characters: 20 });
  const store = { activeId: 's1', sessions: [{ id: 's1', title: '文章', updatedAt: 100, turns: [
    { id: 't1', input: '文章内容', state: 'ready', phase: '完成', scope: 'site', document },
    { id: 't2', input: '另一个链接', state: 'running', phase: '读取中' },
  ] }] };
  const restored = decodeSessions(encodeSessions(store));
  assert.equal(restored.activeId, 's1');
  assert.equal(restored.sessions[0].turns[0].scope, 'site');
  assert.equal(await restored.sessions[0].turns[0].document.file.text(), document.markdown);
  assert.equal(restored.sessions[0].turns[1].state, 'stopped');
  assert.match(restored.sessions[0].turns[1].phase, /中断/);
});
test('unreadable session storage is rejected so it cannot silently replace history', () => {
  assert.deepEqual(decodeSessions(null), { activeId: null, sessions: [] });
  assert.throws(() => decodeSessions('{broken'));
  assert.throws(() => decodeSessions('{"sessions":[{"id":"x"}]}'));
  assert.throws(() => decodeSessions('{"version":2,"sessions":[],"activeId":null}'));
});
test('discard old diagnostics without dropping a document or the current failure',async()=>{
 const {trimReadingActivity}=await import('../src/features/quickRead/sessions.ts');
 const turns=Array.from({length:13},(_,i)=>({input:String(i),document:{markdown:'note '+i},activity:{steps:[]},incomplete:'draft'}));
 const after=trimReadingActivity({turns}).turns;
 assert.equal(after[0].activity,undefined);
 assert.equal(after[0].document.markdown,'note 0');
 assert.equal(after.at(-1).incomplete,'draft');
 assert.equal(after.filter(t=>t.activity).length,12);
})
