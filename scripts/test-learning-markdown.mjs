import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const session = `learning-markdown-${process.pid}`;
function browser(...args) {
  const result = spawnSync('agent-browser', ['--session', session, ...args], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout;
}
const evaluate = code => JSON.parse(browser('eval', code));

test('assistant replies render safe Markdown while user messages and code stay literal', () => {
  const reply = '已生成学习文件：**《学习指南》**。\n\n**核心结论**：按来源描述。\n\n- **阅读顺序**：先理解概念。\n\n`**代码原样**`\n\n[参考资料](https://example.com)\n\n<script>window.markdownAttack = true</script><img src=x onerror="window.markdownAttack=true">\n\n[危险链接](javascript:alert(1))';
  try {
    browser('open', process.env.READER_TEST_URL || 'http://127.0.0.1:1420/');
    browser('wait', '.app-navigation');
    browser('eval', `(async () => {
      const { newSession } = await import('/src/features/learning/model.ts');
      const session = newSession('Markdown 回归');
      session.status = 'ready';
      session.messages = [{ id: 'user', role: 'user', text: '**用户原文**' }, { id: 'reply', role: 'assistant', text: ${JSON.stringify(reply)} }];
      session.files = [{ id: 'file', name: 'guide.md', title: '学习指南', markdown: ${JSON.stringify('# 学习指南\n\n正文')}, status: 'ready' }];
      localStorage.setItem('tiker.learning.v1', JSON.stringify({ sessions: [session], activeId: session.id }));
    })()`);
    browser('reload'); browser('wait', '.app-navigation');
    browser('click', '.app-navigation [aria-label="探知"]');
    browser('wait', '.tz-message.assistant');
    assert.deepEqual(evaluate("[...document.querySelectorAll('.tz-message.assistant strong')].map(node => node.textContent)"), ['《学习指南》', '核心结论', '阅读顺序']);
    assert.equal(evaluate("document.querySelector('.tz-message.assistant li strong')?.textContent"), '阅读顺序');
    assert.equal(evaluate("document.querySelector('.tz-message.assistant code')?.textContent"), '**代码原样**');
    assert.equal(evaluate("document.querySelector('.tz-message.user .tz-message-text').textContent"), '**用户原文**');
    assert.equal(evaluate("!!document.querySelector('.tz-message.assistant script, .tz-message.assistant [onerror], .tz-message.assistant a[href^=javascript]') || !!window.markdownAttack"), false);
    assert.ok(Number(evaluate("getComputedStyle(document.querySelector('.tz-message.assistant strong')).fontWeight")) >= 600);
    browser('click', '.tz-message.assistant strong');
    browser('focus', '.tz-message.assistant a[href="https://example.com"]');
    browser('press', 'Tab');
    assert.equal(evaluate("getComputedStyle(document.activeElement).outlineStyle"), 'none');
    assert.equal(evaluate("getComputedStyle(document.activeElement).boxShadow"), 'none');
    browser('click', '.tz-card-preview'); browser('wait', '#tz-material-panel .te-content');
    browser('click', '.tz-close-preview');
    browser('wait', '--fn', "!document.querySelector('#tz-material-panel')");
    browser('click', '.tz-card-archive'); browser('wait', '.tz-archive-dialog[open]');
    assert.equal(evaluate("getComputedStyle(document.activeElement).outlineStyle"), 'none');
    assert.equal(evaluate("getComputedStyle(document.activeElement).boxShadow"), 'none');
    browser('focus', '[aria-label="关闭材料归档"]');
    assert.equal(evaluate("getComputedStyle(document.activeElement).outlineStyle"), 'none');
    assert.equal(evaluate("getComputedStyle(document.activeElement).boxShadow"), 'none');
    browser('press', 'Escape'); browser('wait', '--fn', "!document.querySelector('.tz-archive-dialog[open]')");
    assert.equal(browser('errors').trim(), '');
    browser('screenshot', '/tmp/tiker-learning-markdown.png');
  } finally {
    browser('close');
  }
});
