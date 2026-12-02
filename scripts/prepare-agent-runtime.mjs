// Build a relocatable runtime and the exact host architecture Node sidecar.
import { cp, mkdir, chmod, rm, readFile, writeFile, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export function validateNodeVersion(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 23)) throw new Error('Explore runtime requires Node >=22.23 (node:sqlite).');
}
export function validateTarget(host, target, arch = process.arch) {
  if (target !== host) throw new Error(`Cross target ${target} needs a matching Node executable; run preparation on the target host.`);
  const expectedArch = {'aarch64':'arm64','x86_64':'x64','i686':'ia32'}[target.split('-')[0]];
  if (expectedArch !== arch) throw new Error('Node and Rust host architectures differ');
}
export async function ensureDependencies(root = projectRoot, force = false) {
  const runtime = path.join(root, 'agent-runtime');
  // Keep a separate marker: npm's own hidden lock omits the package manifest and host architecture.
  const manifest = await readFile(path.join(runtime, 'package.json'));
  const dependencies = JSON.parse(manifest);
  const fingerprint = createHash('sha256').update(await readFile(path.join(runtime, 'package-lock.json'))).update(manifest).update(`${process.platform}:${process.arch}:${process.versions.node}`).digest('hex');
  const marker = path.join(runtime, 'node_modules/.tiker-dependencies');
  let installed = false;
  try {
    installed = (await readFile(marker, 'utf8')) === fingerprint;
    for (const name of Object.keys({...dependencies.dependencies,...dependencies.devDependencies})) await access(path.join(runtime, 'node_modules', name, 'package.json'));
  } catch { installed = false; }
  if (force || !installed) {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], {cwd:runtime, stdio:'inherit', shell:process.platform === 'win32'});
    await mkdir(path.dirname(marker), {recursive:true});
    await writeFile(marker, fingerprint);
  }
}
export async function prepareRuntime({root = projectRoot, installOnly = false, forceInstall = false} = {}) {
  validateNodeVersion();
  if (installOnly) { await ensureDependencies(root, forceInstall); return; }
  const host = execFileSync('rustc', ['-vV'], {encoding:'utf8'}).match(/^host: (.+)$/m)?.[1];
  if (!host) throw new Error('Cannot resolve Rust host triple');
  const target = process.env.TAURI_ENV_TARGET_TRIPLE || process.env.CARGO_BUILD_TARGET || host;
  validateTarget(host, target);
  await ensureDependencies(root, forceInstall);
  execFileSync(process.execPath, [path.join(root,'agent-runtime/scripts/build.mjs')], {cwd:path.join(root,'agent-runtime'),stdio:'inherit'});
  const runtime = path.join(root,'src-tauri/agent-runtime');
  await mkdir(path.join(root,'src-tauri/binaries'), {recursive:true});
  await rm(runtime,{recursive:true,force:true});
  await mkdir(runtime,{recursive:true});
  await cp(path.join(root,'agent-runtime/dist'), path.join(runtime,'dist'), {recursive:true});
  await cp(path.join(root,'agent-runtime/resources'), path.join(runtime,'resources'), {recursive:true});
  const binary=path.join(root,'src-tauri/binaries',`tiker-node-${target}${process.platform==='win32'?'.exe':''}`);
  await cp(process.execPath,binary); await chmod(binary,0o755);
  console.log(`Prepared Explore Node ${process.versions.node} (${target}) and bundled JS resources.`);
  return {binary, main:path.join(runtime,'dist/main.mjs'), target};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareRuntime({installOnly:process.argv.includes('--install-only'),forceInstall:process.argv.includes('--install')});
}
