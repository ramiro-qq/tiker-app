import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,access,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {ensureDependencies,prepareRuntime,validateNodeVersion,validateTarget} from './prepare-agent-runtime.mjs';
test('runtime refuses old Node or mismatched host/target architectures',()=>{
 assert.throws(()=>validateNodeVersion('22.22.0'),/>=22.23/);validateNodeVersion('22.23.0');validateNodeVersion('24.0.0');
 assert.throws(()=>validateTarget('aarch64-apple-darwin','x86_64-apple-darwin','arm64'),/Cross target/);
 assert.throws(()=>validateTarget('x86_64-apple-darwin','x86_64-apple-darwin','arm64'),/architectures differ/);
 validateTarget('aarch64-apple-darwin','aarch64-apple-darwin','arm64');
 validateTarget('x86_64-pc-windows-msvc','x86_64-pc-windows-msvc','x64');
});
test('clean preparation installs locked runtime dependencies before bundling runnable sidecar',{timeout:60000},async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'tiker-clean-runtime-'));try {
 const runtime=path.join(root,'agent-runtime');await mkdir(path.join(runtime,'scripts'),{recursive:true});await mkdir(path.join(runtime,'resources'),{recursive:true});
 const manifest={name:'runtime-preparation-fixture',version:'1.0.0',private:true,type:'module'};
 await writeFile(path.join(runtime,'package.json'),JSON.stringify(manifest));
 await writeFile(path.join(runtime,'package-lock.json'),JSON.stringify({name:manifest.name,version:manifest.version,lockfileVersion:3,requires:true,packages:{'':manifest}}));
 await writeFile(path.join(runtime,'resources/template.md'),'bundled resource');
 await writeFile(path.join(runtime,'scripts/build.mjs'),`import {mkdir,writeFile} from 'node:fs/promises'; await mkdir('dist',{recursive:true}); await writeFile('dist/main.mjs','console.log("bundled fixture")');`);
 await assert.rejects(access(path.join(runtime,'node_modules')));
 const prepared=await prepareRuntime({root});
 assert.match(execFileSync(prepared.binary,[prepared.main],{encoding:'utf8'}),/bundled fixture/);
 assert.equal(await readFile(path.join(root,'src-tauri/agent-runtime/resources/template.md'),'utf8'),'bundled resource');
 const stamp=path.join(runtime,'node_modules/.tiker-dependencies');const before=await readFile(stamp,'utf8');const modified=(await stat(stamp,{bigint:true})).mtimeNs;
 await ensureDependencies(root);assert.equal(await readFile(stamp,'utf8'),before);assert.equal((await stat(stamp,{bigint:true})).mtimeNs,modified);
 // A changed manifest forces a new lock-aware install and stamp.
 manifest.description='changed';await writeFile(path.join(runtime,'package.json'),JSON.stringify(manifest));await ensureDependencies(root);assert.notEqual(await readFile(stamp,'utf8'),before);
 } finally {await rm(root,{recursive:true,force:true});}
});
