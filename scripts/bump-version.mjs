import { readFileSync, writeFileSync } from 'node:fs';

const file = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(file(path), 'utf8');

function parseVersion(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error('版本必须为 major.minor.patch，数字不能含前导零');
  }
  return version.split('.').map(BigInt);
}

function nextVersion(current, [mode, ...args]) {
  const parts = parseVersion(current);
  if (mode === 'set' && args.length === 1) {
    const target = parseVersion(args[0]);
    const index = target.findIndex((value, i) => value !== parts[i]);
    if (index === -1 || target[index] < parts[index]) throw new Error(`新版本必须高于 ${current}`);
    return args[0];
  }
  const index = ['major', 'minor', 'patch'].indexOf(mode);
  if (index < 0 || args.length) throw new Error('用法：npm run version:patch|minor|major 或 npm run version:set -- x.y.z');
  parts[index]++;
  return parts.fill(0n, index + 1).join('.');
}

function bump() {
  const current = JSON.parse(read('package.json')).version;
  const next = nextVersion(current, process.argv.slice(2));
  const updates = new Map();

  function replaceVersion(path, pattern) {
    const text = updates.get(path) ?? read(path);
    const match = text.match(pattern);
    if (!match || match[2] !== current) throw new Error(`${path} 缺少版本或与 ${current} 不一致`);
    updates.set(path, text.replace(pattern, (_, prefix) => prefix + next));
  }

  for (const path of ['package.json', 'package-lock.json', 'src-tauri/tauri.conf.json']) {
    replaceVersion(path, /("version"\s*:\s*")([^"]+)/);
    if (path === 'package-lock.json') {
      replaceVersion(path, /("packages"\s*:\s*\{\s*""\s*:\s*\{[^{}]*?"version"\s*:\s*")([^"]+)/);
    }
    const updated = JSON.parse(updates.get(path));
    if (updated.version !== next || (path === 'package-lock.json' && updated.packages[''].version !== next)) {
      throw new Error(`${path} 根版本字段定位失败`);
    }
  }
  replaceVersion('src-tauri/Cargo.toml', /(^\[package\]\r?\n(?:[^\[\r\n]*\r?\n)*?version\s*=\s*")([^"]+)/m);
  replaceVersion('src-tauri/Cargo.lock', /(^\[\[package\]\]\r?\nname = "tiker"\r?\nversion = ")([^"]+)/m);
  replaceVersion('README.md', /(^当前源码版本：\*\*)([^*]+)(?=\*\*)/m);

  const log = read('CHANGELOG.md');
  const heading = /^## \[Unreleased\][ \t]*(\r?\n)/m;
  if (!heading.test(log) || log.includes(`## [${next}]`)) throw new Error('更新记录缺少 Unreleased 或已存在目标版本');
  const now = new Date();
  const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  updates.set('CHANGELOG.md', log.replace(heading, (line, eol) => `${line}${eol}## [${next}] - ${date}${eol}`));

  for (const [path, text] of updates) writeFileSync(file(path), text);
  console.log(`桌面版本：${current} → ${next}，请核对 CHANGELOG.md 中的更新内容。`);
}

try {
  bump();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
