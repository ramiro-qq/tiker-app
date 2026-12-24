import test from 'node:test';
import assert from 'node:assert/strict';
import { applyExploreResult } from '../src/features/learning/exploreResult.ts';
import { newSession, parseStore } from '../src/features/learning/model.ts';
const ready = () => ({...newSession('学习 Redis'),status:'ready',files:[{id:'old',name:'guide.md',title:'旧材料',markdown:'# 已核验材料',status:'ready'}],selectedId:'old'});
test('clarification and missing evidence preserve published material and source constraints', () => {
 for (const status of ['clarify','needs_sources']) {
  const s={...ready(),sourceUrls:['https://example.org/guide']};
  const n=applyExploreResult(s,{status,title:'Redis',reply:'请补充来源',files:[],sources:[],primaryTagId:'database.redis',skillIds:['database-learning']},'reply');
  assert.deepEqual(n.files,s.files); assert.equal(n.selectedId,'old');
  assert.deepEqual(n.sourceUrls,s.sourceUrls);assert.equal(n.status,'clarify');
  assert.equal(n.messages.at(-1).text,'请补充来源');
 }
});
test('ready results replace materials only after full pipeline and preserve matching IDs', () => {
 const n=applyExploreResult(ready(),{status:'ready',title:'Redis',reply:'材料已完成',sources:[],files:[{name:'guide.md',title:'新版',markdown:'# 新材料'}],primaryTagId:'database.redis',skillIds:['database-learning'],runId:'run-1'},'reply');
 assert.equal(n.files[0].id,'old');assert.equal(n.files[0].status,'ready');assert.equal(n.files[0].markdown,'# 新材料');assert.equal(n.status,'ready');
 const restored=parseStore(JSON.stringify({sessions:[n],activeId:n.id}));
 assert.equal(restored.sessions[0].explore?.primaryTagId,'database.redis');
});
test('an empty ready result is rejected instead of wiping existing materials', () => {
 assert.throws(()=>applyExploreResult(ready(),{status:'ready',title:'Redis',reply:'done',files:[],sources:[]},'reply'),/材料/);
});
test('a paused rewrite retains the published run and shows the separate pending sources on reopen', () => {
  const publishedSource = { title: '已发布资料', url: 'https://old.example', excerpt: '旧原文' };
  const newSource = { title: '新资料', url: 'https://new.example', excerpt: '新原文' };
  const published = {
    ...ready(), sources: [publishedSource],
    explore: { engineVersion: 2, runId: 'published', workflowVersion: 0 },
  };
  const result = {
    status: 'needs_sources', title: '修改草案', reply: '请补充资料', files: [],
    sources: [newSource], runId: 'draft', workflowVersion: 3,
    primaryTagId: 'database.redis', skillIds: ['database-learning'],
  };
  const paused = applyExploreResult(published, result, 'answer');
  const reopened = parseStore(JSON.stringify({ sessions: [paused], activeId: paused.id })).sessions[0];
  assert.deepEqual(reopened.sources, [publishedSource]);
  assert.deepEqual(reopened.explore, published.explore);
  assert.equal(reopened.pendingExplore.runId, 'draft');
  assert.equal(reopened.pendingExplore.workflowVersion, 3);
  assert.equal(reopened.pendingExplore.sourceCount, 1);
  const completed = applyExploreResult(reopened, {
    ...result, status: 'ready', files: [{ name: 'guide.md', title: '新材料', markdown: '# 新材料' }],
  }, 'completion');
  assert.equal(completed.pendingExplore, undefined);
  assert.equal(completed.explore.runId, 'draft');
  assert.deepEqual(completed.sources, [newSource]);
});
test('a paused V2 run does not reclassify a legacy document', () => {
  const paused = applyExploreResult(ready(), {
    status: 'clarify', title: '待确认', reply: '请确认', files: [], sources: [], runId: 'draft',
  }, 'question');
  assert.equal(paused.explore, undefined);
  assert.equal(paused.pendingExplore.runId, 'draft');
});
test('all required URLs in a V2 response can reopen after persistence', () => {
  const sourceUrls = Array.from({ length: 4 }, (_, index) => `https://source.example/${index}`);
  const paused = applyExploreResult(ready(), {
    status: 'needs_sources', title: '补充来源', reply: '请补充', files: [], sources: [], sourceUrls,
  }, 'question');
  assert.deepEqual(parseStore(JSON.stringify({ sessions: [paused] })).sessions[0].sourceUrls, sourceUrls);
});
test('same-name follow-ups keep each previous card under its own reply',()=>{
 const result={status:'ready',title:'A',reply:'done',sources:[],files:[{name:'same.md',title:'A',markdown:'first'}]};
 const first=applyExploreResult(newSession('learn'),result,'answer1');
 const second=applyExploreResult(first,{...result,files:[{...result.files[0],markdown:'second'}]},'answer2');
 const restored=parseStore(JSON.stringify({activeId:second.id,sessions:[second]})).sessions[0];
 assert.equal(restored.files.length,2);
 assert.equal(restored.files.find(f=>f.id===restored.selectedId).markdown,'second');
 assert.equal(restored.files.find(f=>f.responseId==='answer1').markdown,'first');
});
