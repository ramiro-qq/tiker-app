import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { exploreAgent } from '../../shared/agent/explore';
import type { ExploreConfiguration, LearningSkill } from '../../shared/agent/exploreContracts';
import { availableAgentModels, selectAgentModel } from '../../shared/agent/modelPolicy';
import { models, type ModelSettings } from '../../services/models';
import { content } from '../../services/content';
import './ExploreManagement.css';

type Panel = 'skills' | 'workflow' | 'memory' | 'tags';
const panels: [Panel, string][] = [['skills', '学习 Skills'], ['workflow', '学习工作流'], ['memory', '纠错记忆'], ['tags', '知识类型']];
const splitTags = (value: string) => value.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export default function ExploreManagement() {
  const libraryId = useSyncExternalStore(content.subscribe, () => content.getSnapshot().data.libraryId);
  const [panel, setPanel] = useState<Panel>('skills');
  const [data, setData] = useState<ExploreConfiguration | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [importTags, setImportTags] = useState('');
  const [importKind, setImportKind] = useState('domain');
  const [importUpdate, setImportUpdate] = useState(false);
  const [workflow, setWorkflow] = useState('');
  const [memory, setMemory] = useState('');
  const [memoryRule, setMemoryRule] = useState('');
  const [memoryProblem, setMemoryProblem] = useState('');
  const [memoryTags, setMemoryTags] = useState('');
  const [instruction, setInstruction] = useState('');
  const [proposal, setProposal] = useState<{ text: string; summary?: string } | null>(null);
  const [modelList, setModelList] = useState<ModelSettings[]>([]);
  const [manualModelId, setModelId] = useState('');
  const modelId = selectAgentModel(modelList, manualModelId) ?? '';
  const [confirm, setConfirm] = useState('');
  const [editSkill, setEditSkill] = useState<LearningSkill | null>(null);
  const [editTags, setEditTags] = useState('');
  const [tagId, setTagId] = useState('');
  const [tagLabel, setTagLabel] = useState('');
  const [tagParent, setTagParent] = useState('');
  const [tagAliases, setTagAliases] = useState('');
  const generation = useRef(0);
  const workflowBaseRevision = useRef<number | string>(0);
  const memoryBaseRevision = useRef<number | string>(0);

  function accept(next: ExploreConfiguration, updateEditors: 'all' | 'workflow' | 'memory' | 'none' = 'all') {
    setData(next);
    if (updateEditors === 'all' || updateEditors === 'workflow') { setWorkflow(next.workflow.text); workflowBaseRevision.current = next.workflow.revision; }
    if (updateEditors === 'all' || updateEditors === 'memory') { setMemory(next.memory.text); memoryBaseRevision.current = next.memory.revision; }
  }
  useEffect(() => {
    const token = ++generation.current;
    setData(null); setError(''); setProposal(null); setConfirm(''); setEditSkill(null);
    if (!isTauri()) return;
    setBusy(true);
    void Promise.all([exploreAgent.configuration(), models.load()]).then(([next, config]) => {
      if (generation.current !== token) return;
      accept(next);
      setModelList(availableAgentModels(config.models));
    }).catch(error => { if (generation.current === token) setError(errorMessage(error)); })
      .finally(() => { if (generation.current === token) setBusy(false); });
    return () => { generation.current++; };
  }, [libraryId]);

  async function act(action: string, payload?: Record<string, unknown>, message = '已保存') {
    if (busy) return;
    const token = generation.current;
    setBusy(true); setError(''); setNotice('');
    try {
      const next = await exploreAgent.configuration(action, payload);
      if (generation.current !== token) return;
      if (action === 'memory.append') { setMemoryRule(''); setMemoryProblem(''); setMemoryTags(''); }
      accept(next, action === 'get' ? 'all' : action.startsWith('workflow.') ? 'workflow' : action.startsWith('memory.') ? 'memory' : 'none');
      setNotice(message); setConfirm(''); setEditSkill(null);
    } catch (error) { if (generation.current === token) setError(errorMessage(error)); }
    finally { if (generation.current === token) setBusy(false); }
  }
  async function importSkill(directory: boolean) {
    setError('');
    try {
      const path = await exploreAgent.pickSkill(directory);
      if (path) await act('skill.import', { path, tags: splitTags(importTags), kind: importKind, update: importUpdate }, 'Skill 已导入');
    } catch (error) { setError(errorMessage(error)); }
  }
  async function inspect(skill: LearningSkill) {
    if (busy) return;
    const token = generation.current;
    setBusy(true); setError('');
    try {
      const next = await exploreAgent.configuration('skill.inspect', { id: skill.id });
      if (generation.current === token) { setEditSkill(next.inspectedSkill ?? skill); setEditTags(skill.tags.join(', ')); }
    } catch (error) { if (generation.current === token) setError(errorMessage(error)); }
    finally { if (generation.current === token) setBusy(false); }
  }
  async function propose() {
    if (!instruction.trim() || !modelId || busy) return;
    const token = generation.current;
    setBusy(true); setError('');
    try {
      const next = await exploreAgent.proposeWorkflow(instruction, modelId);
      if (generation.current === token) setProposal(next);
    } catch (error) { if (generation.current === token) setError(errorMessage(error)); }
    finally { if (generation.current === token) setBusy(false); }
  }

  return <section className="explore-management" aria-label="探知配置" onKeyDown={event => { if (event.key === 'Escape') { setConfirm(''); setEditSkill(null); } }}>
    <header className="em-heading"><div><h2>探知配置</h2><p>按知识类型选择学习方法，维护本地工作流和纠错经验。</p></div>
      {data && <button disabled={busy} onClick={() => void act('get', undefined, '配置已刷新')}>刷新</button>}
    </header>
    {!isTauri() ? <p className="em-empty">请在桌面应用中管理本地 Skill、工作流与记忆。浏览器预览不会写入本地配置。</p> : <>
      <nav className="em-panels" aria-label="探知配置分类">{panels.map(([id, title]) => <button key={id} aria-pressed={panel === id} onClick={() => { setPanel(id); setConfirm(''); }} >{title}</button>)}</nav>
      {error && <p className="em-error" role="alert">{error}</p>}
      {notice && <p className="em-notice" role="status">{notice}</p>}
      {busy && <p className="em-muted" role="status">正在处理…</p>}
      {!data && !busy && <button onClick={() => void act('get')}>重新读取配置</button>}
      {data && <fieldset disabled={busy} className="em-body">
        {panel === 'skills' && <>
          <div className="em-import"><h3>导入学习 Skill</h3><p>支持 SKILL.md、目录和 ZIP；脚本不会执行。标签决定何时使用此方法。</p>
            <div className="em-row"><label>绑定标签<input value={importTags} onChange={e => setImportTags(e.target.value)} placeholder="frontend 或 ai.rag，逗号分隔" list="em-tags" /></label>
              <label>类型<select value={importKind} onChange={e => setImportKind(e.target.value)}>{['domain', 'research', 'writing', 'review', 'illustration'].map(kind => <option key={kind}>{kind}</option>)}</select></label>
              <button onClick={() => void importSkill(false)}>导入文件 / ZIP</button><button onClick={() => void importSkill(true)}>导入目录</button></div>
            <label className="em-checkbox"><input type="checkbox" checked={importUpdate} onChange={e => setImportUpdate(e.target.checked)} />允许更新相同标识的旧版本</label>
          </div>
          <div className="em-row"><label className="em-grow">搜索 Skill<input aria-label="搜索学习 Skill" value={filter} onChange={e => setFilter(e.target.value)} placeholder="名称或说明" /></label>
            <label>标签<select value={tagFilter} onChange={e => setTagFilter(e.target.value)}><option value="">全部知识类型</option>{data.tags.filter(tag => !tag.deleted).map(tag => <option key={tag.id} value={tag.id}>{tag.label}</option>)}</select></label></div>
          <ul className="em-skills">{data.skills.filter(skill => (!filter || `${skill.name ?? skill.id} ${skill.description ?? ''}`.toLowerCase().includes(filter.toLowerCase())) && (!tagFilter || skill.tags.includes(tagFilter))).map(skill => <li key={skill.id}>
            <div className="em-skill-title"><div><strong>{skill.name ?? skill.id}</strong><small>{skill.builtin ? '内置' : '已导入'} · v{skill.version} · {skill.kind}</small></div>
              <button aria-pressed={skill.enabled} disabled={skill.compatible === false && !skill.enabled} onClick={() => void act('skill.toggle', { id: skill.id, enabled: !skill.enabled })}>{skill.enabled ? '已启用' : '已禁用'}</button></div>
            {skill.description && <p>{skill.description}</p>}<p className="em-muted">{skill.tags.join(' · ') || '尚未绑定标签'}</p>
            {skill.compatible === false && <p className="em-error">{skill.compatibilityError || '此 Skill 需要尚未支持的能力，无法启用。'}</p>}
            <div className="em-row"><button onClick={() => void inspect(skill)}>{skill.builtin ? '查看 Skill' : '查看与绑定标签'}</button>
              {!skill.builtin && (confirm === skill.id ? <><span>删除此 Skill？</span><button className="em-danger" onClick={() => void act('skill.delete', { id: skill.id }, 'Skill 已删除')}>确认删除</button><button onClick={() => setConfirm('')}>取消</button></> : <button onClick={() => setConfirm(skill.id)}>删除</button>)}</div>
            {editSkill?.id === skill.id && <div className="em-detail"><label>知识类型标签<input aria-label={`${skill.id} 的标签`} readOnly={skill.builtin} value={editTags} onChange={e => setEditTags(e.target.value)} list="em-tags" /></label>
              <div className="em-row">{!skill.builtin && <button onClick={() => void act('skill.bind', { id: skill.id, tags: splitTags(editTags), kind: skill.kind })}>保存标签</button>}<button onClick={() => setEditSkill(null)}>关闭详情</button></div>
              {editSkill.text && <pre>{editSkill.text}</pre>}</div>}
          </li>)}</ul>
          {!data.skills.length && <p className="em-empty">暂无学习 Skill。</p>}
        </>}
        {panel === 'workflow' && <>
          <h3>本地学习工作流</h3><p>调整调研顺序、材料编写要求和预算。必需的证据检查与记忆读取会保留。</p>
          {data.workflow.error && <p role="alert" className="em-error">编辑文件尚未生效：{data.workflow.error}</p>}
          <label>工作流 Markdown<textarea className="em-code" aria-label="工作流 Markdown" rows={22} spellCheck={false} value={workflow} onChange={e => setWorkflow(e.target.value)} /></label>
          <div className="em-row"><button className="em-primary" onClick={() => void act('workflow.save', { text: workflow, expectedRevision: workflowBaseRevision.current }, '工作流已校验并生效')}>保存并应用</button>
            <button onClick={() => void act('workflow.reset', undefined, '已恢复初始工作流，可撤销')}>一键重置工作流</button><button onClick={() => void act('workflow.undo', undefined, '已恢复重置前的工作流')}>撤销重置</button><small>版本 {data.workflow.revision}</small></div>
          <details><summary>根据要求调整工作流</summary><div className="em-detail"><p>先生成修改草案，检查后再应用到本地。</p>
            <label>使用已配置模型<select value={modelId} onChange={e => setModelId(e.target.value)} aria-label="工作流编辑模型"><option value="" disabled>请选择可用的自定义模型</option>{modelList.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}</select></label>
            <label>调整要求<textarea rows={3} value={instruction} onChange={e => setInstruction(e.target.value)} placeholder="例如：先看中文官方文档，再补充掘金的实践案例" /></label>
            <button disabled={!modelId || !instruction.trim()} onClick={() => void propose()}>生成修改草案</button>
            {proposal && <div className="em-proposal"><p>{proposal.summary || '请比较草案与当前工作流，确认后应用。'}</p><pre>{proposal.text}</pre><div className="em-row"><button onClick={() => { setWorkflow(proposal.text); setProposal(null); setNotice('草案已放入编辑器，点击“保存并应用”生效'); }}>放入编辑器</button><button onClick={() => setProposal(null)}>放弃草案</button></div></div>}
          </div></details>
        </>}
        {panel === 'memory' && <>
          <h3>本地纠错记忆</h3><p>生成和改写每一章前重新读取。超出上限时从最早的完整条目开始淘汰。</p>
          <p className="em-muted">{data.memory.bytes.toLocaleString()} / 65,536 字节 · {Array.isArray(data.memory.entries) ? data.memory.entries.length : data.memory.entries} / 128 条 · 版本 {data.memory.revision}</p>
          {data.memory.error && <p role="alert" className="em-error">记忆读取异常：{data.memory.error}。请检查内容，或清空后重新记录。</p>}
          {memory !== data.memory.text && <p className="em-notice">Markdown 有未保存修改，请先保存，再逐条管理。</p>}
          <form className="em-import" onSubmit={event => { event.preventDefault(); void act('memory.append', { problem: memoryProblem.trim(), rule: memoryRule.trim(), tagIds: splitTags(memoryTags).length ? splitTags(memoryTags) : ['*'], basis: 'user_correction', expectedRevision: data.memory.revision }, '纠错规则已添加'); }}>
            <h3>新增纠错规则</h3><label>之前的问题<input required value={memoryProblem} onChange={e => setMemoryProblem(e.target.value)} placeholder="例如：教程使用了过时的 API" /></label>
            <label>以后如何处理<textarea required rows={2} value={memoryRule} onChange={e => setMemoryRule(e.target.value)} placeholder="例如：示例必须说明适用版本，并核对官方文档" /></label>
            <div className="em-row"><label>适用标签<input value={memoryTags} onChange={e => setMemoryTags(e.target.value)} placeholder="留空适用于全部学习任务" list="em-tags" /></label><button disabled={!memoryRule.trim() || !memoryProblem.trim() || memory !== data.memory.text}>添加规则</button></div>
          </form>
          <ul className="em-skills">{data.memory.entries.map(entry => <li key={entry.id}><strong>{entry.rule}</strong><p>{entry.problem}</p><p className="em-muted">{entry.tagIds.join(' · ')} · {new Date(entry.createdAt).toLocaleString()}</p>
            <div className="em-row"><button disabled={memory !== data.memory.text} aria-pressed={entry.status === 'enabled'} onClick={() => void act('memory.toggle', { id: entry.id, enabled: entry.status !== 'enabled', expectedRevision: data.memory.revision })}>{entry.status === 'enabled' ? '已启用' : '已禁用'}</button>
              {confirm === `memory:${entry.id}` ? <><span>删除此规则？</span><button className="em-danger" disabled={memory !== data.memory.text} onClick={() => void act('memory.delete', { id: entry.id, expectedRevision: data.memory.revision }, '规则已删除')}>确认删除规则</button><button onClick={() => setConfirm('')}>取消</button></> : <button disabled={memory !== data.memory.text} onClick={() => setConfirm(`memory:${entry.id}`)}>删除规则</button>}</div>
          </li>)}</ul>
          <details><summary>编辑记忆 Markdown</summary><p className="em-muted">保留头部及 memory-entry 条目结构；普通文本无法作为规则保存。也可使用上方表单添加。</p>
          <label>记忆 Markdown<textarea aria-label="记忆 Markdown" className="em-code" rows={20} spellCheck={false} value={memory} onChange={e => setMemory(e.target.value)} /></label>
          <div className="em-row"><button className="em-primary" onClick={() => void act('memory.save', { text: memory, expectedRevision: memoryBaseRevision.current }, '纠错记忆已保存')}>保存记忆</button>
            {confirm === 'clear-memory' ? <><span>清空当前库的全部纠错记忆？</span><button className="em-danger" onClick={() => void act('memory.clear', { expectedRevision: data.memory.revision }, '纠错记忆已清空')}>确认清空</button><button onClick={() => setConfirm('')}>取消</button></> : <button onClick={() => setConfirm('clear-memory')}>清空记忆</button>}</div></details>
        </>}
        {panel === 'tags' && <>
          <h3>学习知识类型</h3><p>标签用于匹配 Skill，支持父级类别和别名；不会替代目标澄清。</p>
          <form className="em-tag-form" onSubmit={e => { e.preventDefault(); void act('tag.save', { id: tagId, label: tagLabel, parentId: tagParent || undefined, aliases: splitTags(tagAliases) }, '知识类型已保存'); }}>
            <label>稳定标识<input required value={tagId} onChange={e => setTagId(e.target.value)} placeholder="例如 frontend.testing" /></label>
            <label>显示名称<input required value={tagLabel} onChange={e => setTagLabel(e.target.value)} placeholder="例如 前端测试" /></label>
            <label>父级类别<select value={tagParent} onChange={e => setTagParent(e.target.value)}><option value="">无父级</option>{data.tags.filter(tag => !tag.deleted && tag.id !== tagId).map(tag => <option key={tag.id} value={tag.id}>{tag.label}</option>)}</select></label>
            <label>别名<input value={tagAliases} onChange={e => setTagAliases(e.target.value)} placeholder="逗号分隔" /></label><button type="submit">保存知识类型</button>
          </form>
          <ul className="em-tags">{data.tags.filter(tag => !tag.deleted).map(tag => <li key={tag.id}><div><strong>{tag.label}</strong><small>{tag.id}{tag.aliases?.length ? ` · ${tag.aliases.join('、')}` : ''}</small></div><button onClick={() => { setTagId(tag.id); setTagLabel(tag.label); setTagParent(tag.parentId ?? ''); setTagAliases(tag.aliases?.join(', ') ?? ''); }}>编辑</button></li>)}</ul>
        </>}
        <datalist id="em-tags">{data.tags.filter(tag => !tag.deleted).map(tag => <option key={tag.id} value={tag.id}>{tag.label}</option>)}</datalist>
      </fieldset>}
    </>}
  </section>;
}
