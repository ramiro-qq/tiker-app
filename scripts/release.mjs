import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';

const { BEFORE, GITHUB_OUTPUT, GITHUB_SHA, RELEASE_TAG } = process.env;
const read = path => readFileSync(path, 'utf8');
const version = JSON.parse(read('package.json')).version;
const tag = `v${version}`;
const valid = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
assert.match(tag, valid);
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trim();
const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function notes() {
  const sections = read('CHANGELOG.md').split(/^## /m).filter(s => s.startsWith(`[${version}]`));
  assert.equal(sections.length, 1, '必须有唯一的当前版本更新记录');
  const body = sections[0].split('\n').slice(1).join('\n').trim();
  assert(body, '请填写本次更新说明');
  return `${body}\n\n源码提交：${GITHUB_SHA}\n\n未配置正式签名及公证，平台安装验收待确认。\n\n### macOS 首次打开\n\n应用尚未做 Apple 开发者签名与公证，浏览器下载后 macOS 可能提示"Tiker 已损坏，无法打开"。这不代表安装包有问题，安装后在终端执行下面命令去除隔离属性即可正常启动：\n\n\`\`\`sh\nxattr -dr com.apple.quarantine /Applications/Tiker.app\n\`\`\`\n\n配置正式签名与公证后该提示会自动消失。\n`;
}

function detect() {
  if (/^0+$/.test(BEFORE)) return;
  const previous = 'v' + JSON.parse(run('git', 'show', `${BEFORE}:package.json`)).version;
  if (tag === previous) {
    const retry = run('git', 'log', '-1', '--format=%(trailers:key=Release-Retry,valueonly)');
    if (retry !== tag) return;
    assert(!run('git', 'tag', '--list', tag), '标签已创建，请重跑原发布任务');
  } else {
    assert(compare(tag, previous) > 0, '禁止回退版本');
  }
  notes();
  appendFileSync(GITHUB_OUTPUT, `tag=${tag}\n`);
}

function prepare() {
  mkdirSync('assets');
  const platforms = [
    ['aarch64-apple-darwin', 'macos-arm64', ['dmg']],
    ['x86_64-apple-darwin', 'macos-x64', ['dmg']],
    ['x86_64-pc-windows-msvc', 'windows-x64', ['exe', 'msi']],
    ['x86_64-unknown-linux-gnu', 'linux-x64', ['AppImage', 'deb', 'rpm']],
  ];
  for (const [target, name, formats] of platforms) {
    const dir = `candidates/tiker-${target}`;
    const sums = read(`${dir}/SHA256SUMS.txt`).split(/\r?\n/);
    function collect(source, dest) {
      const path = `${dir}/${source}`;
      assert(statSync(path).size > 0 && sums.includes(`${hash(path)}  ${source}`), `校验失败：${path}`);
      copyFileSync(path, `assets/${dest}`);
    }
    for (const ext of formats) {
      const files = readdirSync(dir).filter(f => f.toLowerCase().endsWith(`.${ext.toLowerCase()}`));
      assert.equal(files.length, 1, `${target} 必须有一个 ${ext} 安装包`);
      collect(files[0], `Tiker-${version}-${name}.${ext}`);
    }
    if (name === 'linux-x64') collect('tiker-clipper.zip', 'Tiker-clipper.zip');
  }
  const sums = readdirSync('assets').sort().map(file => `${hash(`assets/${file}`)}  ${file}\n`);
  writeFileSync('assets/SHA256SUMS.txt', sums.join(''));
  writeFileSync('notes.md', notes());
}

function draft() {
  assert.equal(tag, RELEASE_TAG);
  const gh = (...args) => run('gh', ...args);
  const api = (path, ...args) => gh('api', `repos/{owner}/{repo}/${path}`, ...args);
  const tags = JSON.parse(api('tags?per_page=100', '--paginate', '--slurp')).flat();
  const existing = tags.find(t => t.name === tag);
  assert(!tags.some(t => valid.test(t.name) && compare(t.name, tag) > 0), '已有更新标签');
  const release = JSON.parse(api('releases?per_page=100', '--paginate', '--slurp')).flat().find(r => r.tag_name === tag);
  if (existing) assert.equal(existing.commit.sha, GITHUB_SHA, '标签属于其他提交');
  if (release) {
    assert(existing, '已有未绑定标签的版本，请人工核对');
    if (!release.draft) return console.log('已公开，不覆盖');
    assert.equal(release.target_commitish, GITHUB_SHA, '草稿提交不一致');
  }
  if (!existing) api('git/refs', '-f', `ref=refs/tags/${tag}`, '-f', `sha=${GITHUB_SHA}`);
  if (!release) gh('release', 'create', tag, '--verify-tag', '--target', GITHUB_SHA, '--draft', '--title', `Tiker ${tag}`, '--notes-file', 'notes.md');
  // 断点重试只补缺失附件，不混用不同构建的同名文件。
  const missing = [];
  for (const file of readdirSync('assets')) {
    const uploaded = release?.assets.find(asset => asset.name === file);
    if (uploaded) assert.equal(uploaded.digest, `sha256:${hash(`assets/${file}`)}`, `草稿附件不同：${file}`);
    else missing.push(`assets/${file}`);
  }
  if (missing.length) gh('release', 'upload', tag, ...missing);
  const saved = JSON.parse(gh('release', 'view', tag, '--json', 'databaseId,isDraft,tagName'));
  assert(saved.isDraft && saved.tagName === tag, '未找到对应发行草稿');
  const files = JSON.parse(api(`releases/${saved.databaseId}/assets`));
  assert.equal(files.length, readdirSync('assets').length);
  for (const file of readdirSync('assets')) {
    const asset = files.find(a => a.name === file);
    assert.equal(asset?.state, 'uploaded', file);
    assert.equal(asset.digest, `sha256:${hash(`assets/${file}`)}`, file);
  }
  console.log(`${tag} 草稿已验证，${files.length} 个附件的 SHA256 均一致`);
}

switch (process.argv[2]) {
  case 'detect': detect(); break;
  case 'prepare': prepare(); break;
  case 'draft': draft(); break;
  default: throw new Error('请选择 detect、prepare 或 draft');
}
