import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Bold, Italic, Underline, AlignLeft, AlignCenter, AlignRight, Undo2, Redo2, Save, Download, Plus, Search, X, ChevronDown, PaintBucket, Type, PanelLeftClose } from 'lucide-react';
import { createWorkbook, loadWorkbook, serializeWorkbook, cellInput, cellText, setCellInput, pasteCells, toBase64, fromBase64, type Workbook, type Worksheet } from './spreadsheet/workbook';
import { openFile, closeFile, saveAttachment } from '../services/files';
import type { LibraryNode } from './library/model';
import type { PreviewFile } from './preview/contracts';
import './Spreadsheet.css';
type Point = { row: number; col: number };
function sheetExtent(sheet: Worksheet) {
 let rowCount = 0;
 let colCount = 0;
 sheet.eachRow(row => row.eachCell(cell => { rowCount = Math.max(rowCount, Number(cell.row)); colCount = Math.max(colCount, Number(cell.col)); }));
 for (const range of sheet.model.merges || []) {
  const end = sheet.getCell(range.split(':').pop()!);
  rowCount = Math.max(rowCount, Number(end.row));
  colCount = Math.max(colCount, Number(end.col));
 }
 return { rows: rowCount, cols: colCount };
}
function colName(col: number) { let name = ''; for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name; return name; }
function formatSavedTime(time: number) { return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }); }
export default function Spreadsheet({ file, onChange, onToggleLibrary, saveKey, folderName, onPersist }: { file: LibraryNode; onChange: (patch: Partial<LibraryNode>) => boolean | void; onPersist?: () => Promise<void>; onToggleLibrary: () => void; saveKey: string; folderName: string }) {
 const wb = useRef<Workbook | null>(null);
 const descriptor = useRef<PreviewFile | null>(null);
 const patch = useRef(onChange);
 patch.current = onChange;
 const [ready, setReady] = useState(false);
 const [version, setVersion] = useState(0);
 const [sheetId, setSheetId] = useState(0);
 const [active, setActive] = useState<Point>({ row: 2, col: 1 });
 const [anchor, setAnchor] = useState<Point>({ row: 2, col: 1 });
 const [editing, setEditing] = useState(false);
 const [draft, setDraft] = useState('');
 const [tab, setTab] = useState('');
 const [panelLeft, setPanelLeft] = useState(0);
 const [zoom, setZoom] = useState(100);
 const [top, setTop] = useState(0);
 const [error, setError] = useState('');
 const [status, setStatus] = useState('');
 const [busy, setBusy] = useState(false);
 const [find, setFind] = useState('');
 const [showFind, setShowFind] = useState(false);
 const [showGrid, setShowGrid] = useState(true);
 const [renaming, setRenaming] = useState(false);
 const [sheetName, setSheetName] = useState('');
 const [titleEditing, setTitleEditing] = useState(false);
 const [titleDraft, setTitleDraft] = useState('');
 const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
 const [savedAt, setSavedAt] = useState<number | null>(null);
 const dimensions = useRef(new Map<number, { rows: number; cols: number }>());
 const grid = useRef<HTMLDivElement>(null);
 const ribbon = useRef<HTMLDivElement>(null);
 const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
 const undo = useRef<Workbook['model'][]>([]);
 const redo = useRef<Workbook['model'][]>([]);
 const lastPersistError = useRef<unknown>(null);
 const pending = useRef(false);
 const saveQueue = useRef(Promise.resolve());
 const persist = () => {
  if (!wb.current || !pending.current) return;
  pending.current = false;
  const snapshot = createWorkbook();
  snapshot.model = structuredClone(wb.current.model);
  saveQueue.current = saveQueue.current.then(async () => {
   try {
    const bytes = await serializeWorkbook(snapshot);
    if (patch.current({ content: 'xlsx:' + toBase64(bytes) }) === false) throw new Error('资料库写入失败');
    await onPersist?.();
    lastPersistError.current = null;
    setSaveState('saved');
    setSavedAt(Date.now());
   } catch (e) {
    lastPersistError.current = e;
    pending.current = true;
    setSaveState('error');
    setError('保存失败：' + String(e) + '。请重试或导出备份。');
   }
  });
 };
 useEffect(() => {
  let alive = true;
  void (async () => {
   try {
    let book: Workbook;
    if (file.content.startsWith('xlsx:')) book = await loadWorkbook(fromBase64(file.content.slice(5)), file.title.replace(/\.(csv|tsv)$/i, '.xlsx'));
    else if (file.sourceGrant) {
     const opened = await openFile(file.sourceGrant);
     if (!alive) { await closeFile(opened); return; }
     descriptor.current = opened;
     const response = await fetch(opened.url);
     if (!response.ok) throw new Error('无法读取表格文件');
     book = await loadWorkbook(new Uint8Array(await response.arrayBuffer()), opened.name);
    } else {
     book = createWorkbook();
     if (file.rows?.length) {
      const sh = book.worksheets[0];
      file.rows.forEach(row => sh.addRow(row));
      sh.getColumn(1).width = 29.7;
      for (let c = 2; c <= 14; c++) sh.getColumn(c).width = 17.1;
      sh.getRow(1).font = { bold: true, size: 11 };
     }
    }
    if (file.sourceGrant) {
     if (!descriptor.current) descriptor.current = await openFile(file.sourceGrant);
     if (file.sourceRevision) {
      if (file.sourceRevision !== descriptor.current.revision) setError('原文件已在其他程序中改变。资料库编辑仍保留，请导出副本或重新导入原文件。');
      descriptor.current.revision = file.sourceRevision;
     } else patch.current({ sourceRevision: descriptor.current.revision });
    }
    if (!alive) {
     if (descriptor.current) void closeFile(descriptor.current);
     return;
    }
    wb.current = book;
    for (const sh of book.worksheets) {
     const used = sheetExtent(sh);
     dimensions.current.set(sh.id, { rows: Math.max(100, used.rows + 20), cols: Math.min(16384, Math.max(14, used.cols + 4)) });
    }
    setSheetId(book.worksheets[0].id);
    setReady(true);
   } catch (e) { if (alive) setError('无法打开表格：' + String(e)); }
  })();
  return () => {
   alive = false;
   if (timer.current) clearTimeout(timer.current);
   persist();
   if (descriptor.current) void closeFile(descriptor.current);
  };
 }, [file.id]);
 useEffect(() => {
  if (!tab) return;
  const close = (e: PointerEvent) => { if (!ribbon.current?.contains(e.target as Node)) setTab(''); };
  const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setTab(''); };
  document.addEventListener('pointerdown', close);
  document.addEventListener('keydown', escape);
  return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape); };
 }, [tab]);
 const sheet = wb.current?.getWorksheet(sheetId);
 useEffect(() => { if (sheet) setDraft(cellInput(sheet.getCell(active.row, active.col))); }, [active, sheetId, version, ready]);
 const mutate = (action: (sheet: Worksheet) => void) => {
  if (!sheet || !wb.current) return;
  const before = structuredClone(wb.current.model);
  try {
   undo.current.push(before);
   if (undo.current.length > 30) undo.current.shift();
   redo.current = [];
   action(sheet);
   const size = dimensions.current.get(sheet.id), used = sheetExtent(sheet);
   dimensions.current.set(sheet.id, { rows: Math.max(size?.rows || 100, used.rows + 20), cols: Math.min(16384, Math.max(size?.cols || 14, used.cols + 4)) });
   pending.current = true;
   setError('');
   setSaveState('saving');
   setVersion(v => v + 1);
   if (timer.current) clearTimeout(timer.current);
   timer.current = setTimeout(persist, 500);
  } catch (e) {
   wb.current.model = before;
   undo.current.pop();
   setVersion(v => v + 1);
   setError(String(e));
  }
 };
 const history = (reverse: boolean) => {
  if (!wb.current) return;
  const source = reverse ? redo : undo, target = reverse ? undo : redo;
  const model = source.current.pop();
  if (!model) return;
  target.current.push(structuredClone(wb.current.model));
  wb.current.model = model;
  if (!wb.current.getWorksheet(sheetId)) setSheetId(wb.current.worksheets[0].id);
  pending.current = true;
  setSaveState('saving');
  setVersion(v => v + 1);
  persist();
 };
 const bounds = { r1: Math.min(active.row, anchor.row), r2: Math.max(active.row, anchor.row), c1: Math.min(active.col, anchor.col), c2: Math.max(active.col, anchor.col) };
 const each = (action: (cell: ReturnType<Worksheet['getCell']>) => void) => mutate(sh => { for (let r = bounds.r1; r <= bounds.r2; r++) for (let c = bounds.c1; c <= bounds.c2; c++) action(sh.getCell(r, c)); });
 const commit = () => { if (sheet && draft !== cellInput(sheet.getCell(active.row, active.col))) mutate(sh => setCellInput(sh, sh.getCell(active.row, active.col).address, draft)); setEditing(false); };
 const move = (row: number, col: number, extend = false) => {
  const point = { row: Math.min(1048576, Math.max(1, row)), col: Math.min(16384, Math.max(1, col)) };
  setActive(point);
  if (!extend) setAnchor(point);
  setEditing(false);
  requestAnimationFrame(() => {
   const element = grid.current?.querySelector<HTMLElement>(`[aria-label="${colName(point.col)}${point.row}"]`);
   element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
 };
 const download = async () => {
  if (!wb.current) return;
  const bytes = await serializeWorkbook(wb.current);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.title.replace(/\.(csv|tsv)$/i, '').replace(/\.xlsx$/i, '') + '.xlsx';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
 };
 const save = async () => {
  if (!wb.current || busy) return;
  setBusy(true);
  setError('');
  try {
   commit();
   persist();
   await saveQueue.current;
   if (lastPersistError.current) throw lastPersistError.current;
   if (file.sourceGrant) {
    if (!descriptor.current) descriptor.current = await openFile(file.sourceGrant);
    const bytes = /\.(csv|tsv)$/i.test(descriptor.current.name)
     ? new TextEncoder().encode(sheetToDelimited(sheet!, /\.tsv$/i.test(descriptor.current.name) ? '\t' : ','))
     : await serializeWorkbook(wb.current);
    const revision = await saveAttachment(file.sourceGrant, bytes, descriptor.current.revision);
    descriptor.current.revision = revision;
    patch.current({ sourceRevision: revision });
   }
   setSaveState('saved');
   setSavedAt(Date.now());
  } catch (e) {
   setSaveState('error');
   setError('保存原文件失败：' + String(e) + '。修改已保留，可导出为副本。');
  } finally { setBusy(false); }
 };
 const findNext = () => {
  if (!sheet || !find) return;
  const matches: Point[] = [];
  sheet.eachRow(row => row.eachCell(cell => { if (cellText(wb.current!, sheet, cell.address).toLowerCase().includes(find.toLowerCase())) matches.push({ row: Number(cell.row), col: Number(cell.col) }); }));
  const index = matches.findIndex(p => p.row === active.row && p.col === active.col);
  const next = matches[(index + 1) % matches.length];
  if (next) { setStatus(''); move(next.row, next.col); grid.current?.scrollTo({ top: Math.max(0, (next.row - 3) * 38 * zoom / 100) }); }
  else setStatus('没有匹配的单元格');
 };
 const rename = () => {
  if (!sheet) return;
  try { mutate(sh => { sh.name = sheetName.trim(); }); setRenaming(false); }
  catch (e) { setError(String(e)); }
 };
 const commitTitle = () => {
  const next = titleDraft.trim();
  setTitleEditing(false);
  if (next && next !== file.title) patch.current({ title: next });
 };
 const openTab = (name: string, button: HTMLButtonElement) => {
  if (tab === name) { setTab(''); return; }
  const nav = button.closest('nav');
  setPanelLeft(button.offsetLeft - (nav?.scrollLeft || 0));
  setTab(name);
 };
 const closeAfter = (action: () => void) => () => { action(); setTab(''); };
 const tool = (label: string, icon: ReactNode, action: () => void, disabled = false) => <button type="button" title={label} aria-label={label} onClick={action} disabled={disabled}>{icon}</button>;
 if (!ready || !sheet) return <section className="ss-root"><p role={error ? 'alert' : 'status'}>{error || '正在打开表格…'}</p></section>;
 const cell = sheet.getCell(active.row, active.col);
 const rows = Math.max(dimensions.current.get(sheet.id)?.rows || 100, active.row + 20);
 const cols = Math.min(16384, Math.max(dimensions.current.get(sheet.id)?.cols || 14, active.col + 4));
 const frozen = sheet.views?.some(v => v.state === 'frozen' && v.ySplit);
 const start = frozen ? 1 : Math.max(1, Math.floor(top / (38 * zoom / 100)) - 3);
 const end = frozen ? rows : Math.min(rows, start + 55);
 const panelLeftClamped = typeof window === 'undefined' ? panelLeft : Math.max(8, Math.min(panelLeft, window.innerWidth - 540));
 const saveLabel = saveState === 'saving' ? '正在自动保存…' : saveState === 'error' ? '自动保存失败' : savedAt ? `已自动保存 ${formatSavedTime(savedAt)}` : '自动保存已开启';
 return <section className="ss-root" aria-label="表格编辑器" onKeyDown={e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === saveKey.toLowerCase()) { e.preventDefault(); void save(); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); history(e.shiftKey); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); setShowFind(true); }
 }}>
  <header className="ss-header">
   <button className="ss-library-toggle" aria-label="切换资料目录" onClick={onToggleLibrary}><PanelLeftClose size={16} /></button>
   <span>{folderName}</span>
   <div>
    <span className="ss-save-status" role="status">{saveLabel}</span>
    {tool('保存表格', <Save size={16} />, () => void save(), busy)}
    {tool('导出表格', <Download size={16} />, () => void download())}
   </div>
  </header>
  <div className="ss-title">
   {titleEditing
    ? <input className="ss-title-input" autoFocus aria-label="表格标题" value={titleDraft} onChange={e => setTitleDraft(e.target.value)} onBlur={commitTitle} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitTitle(); } if (e.key === 'Escape') { e.preventDefault(); setTitleDraft(file.title); setTitleEditing(false); } }} />
    : <h1 title="双击编辑标题" onDoubleClick={() => { setTitleDraft(file.title); setTitleEditing(true); }}>{file.title}</h1>}
   <span className="tag-chip">{file.tags[0] || '表格资料'}</span>
  </div>
  <div className="ss-ribbon" ref={ribbon}>
   <nav className="ss-tabs" aria-label="表格菜单">
    {['文件', '开始', '插入', '页面布局', '公式', '数据', '审阅', '视图', '帮助'].map(name => <button key={name} className={tab === name ? 'active' : ''} aria-expanded={tab === name} aria-controls="ss-tool-panel" onClick={e => openTab(name, e.currentTarget)}>{name}</button>)}
   </nav>
   {tab && <div id="ss-tool-panel" className="ss-toolbar" role="toolbar" aria-label={`${tab}工具栏`} style={{ left: panelLeftClamped }}>
    {tab === '开始' ? <>
     {tool('撤销', <Undo2 size={15} />, () => history(false), !undo.current.length)}
     {tool('重做', <Redo2 size={15} />, () => history(true), !redo.current.length)}
     <span className="ss-separator" />
     <select aria-label="字体" value={cell.font?.name || 'Inter'} onChange={e => each(c => { c.font = { ...c.font, name: e.target.value }; })}>{['Inter', 'Noto Sans SC', 'Arial', '宋体', '等线'].map(font => <option key={font}>{font}</option>)}</select>
     <select aria-label="字号" value={cell.font?.size || 11} onChange={e => each(c => { c.font = { ...c.font, size: Number(e.target.value) }; })}>{[9, 10, 11, 12, 14, 16, 18, 20, 24, 30].map(n => <option key={n}>{n}</option>)}</select>
     {tool('加粗', <Bold size={15} />, () => each(c => { c.font = { ...c.font, bold: !c.font?.bold }; }))}
     {tool('斜体', <Italic size={15} />, () => each(c => { c.font = { ...c.font, italic: !c.font?.italic }; }))}
     {tool('下划线', <Underline size={15} />, () => each(c => { c.font = { ...c.font, underline: !c.font?.underline }; }))}
     <label className="ss-color" title="文字颜色"><Type size={15} /><input type="color" aria-label="文字颜色" value={'#' + (cell.font?.color?.argb?.slice(-6) || '242933')} onChange={e => each(c => { c.font = { ...c.font, color: { argb: 'FF' + e.target.value.slice(1) } }; })} /></label>
     <label className="ss-color" title="填充颜色"><PaintBucket size={15} /><input type="color" aria-label="填充颜色" onChange={e => each(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + e.target.value.slice(1) } }; })} /></label>
     <span className="ss-separator" />
     {tool('左对齐', <AlignLeft size={15} />, () => each(c => { c.alignment = { ...c.alignment, horizontal: 'left' }; }))}
     {tool('居中对齐', <AlignCenter size={15} />, () => each(c => { c.alignment = { ...c.alignment, horizontal: 'center' }; }))}
     {tool('右对齐', <AlignRight size={15} />, () => each(c => { c.alignment = { ...c.alignment, horizontal: 'right' }; }))}
     <select aria-label="数字格式" value={cell.numFmt || 'General'} onChange={e => each(c => { c.numFmt = e.target.value; })}>{[['General', '常规'], ['0.00', '数值'], ['0.00%', '百分比'], ['¥#,##0.00', '货币']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
     <button onClick={() => each(c => { c.border = { top: { style: 'thin', color: { argb: 'FFD1D8E0' } }, bottom: { style: 'thin', color: { argb: 'FFD1D8E0' } }, left: { style: 'thin', color: { argb: 'FFD1D8E0' } }, right: { style: 'thin', color: { argb: 'FFD1D8E0' } } }; })}>边框</button>
     <button onClick={() => each(c => { c.alignment = { ...c.alignment, wrapText: !c.alignment?.wrapText }; })}>自动换行</button>
     <button onClick={() => mutate(sh => sh.mergeCells(bounds.r1, bounds.c1, bounds.r2, bounds.c2))}>合并单元格</button>
     <button onClick={() => mutate(sh => sh.unMergeCells(cell.address))}>取消合并</button>
    </> : tab === '文件' ? <>
     <button onClick={closeAfter(() => void save())}>保存</button>
     <button onClick={closeAfter(() => void download())}>导出 XLSX</button>
    </> : tab === '插入' ? <>
     <button onClick={closeAfter(() => mutate(sh => sh.insertRow(active.row, [])))}>插入行</button>
     <button onClick={closeAfter(() => mutate(sh => sh.spliceColumns(active.col, 0, [])))}>插入列</button>
     <button onClick={closeAfter(() => mutate(() => { const name = `工作表${wb.current!.worksheets.length + 1}`; setSheetId(wb.current!.addWorksheet(name).id); }))}>新建工作表</button>
     <button onClick={closeAfter(() => mutate(sh => sh.spliceRows(active.row, 1)))}>删除行</button>
     <button onClick={closeAfter(() => mutate(sh => sh.spliceColumns(active.col, 1)))}>删除列</button>
    </> : tab === '公式' ? <>
     {['SUM', 'AVERAGE', 'COUNT', 'MAX', 'MIN'].map(fn => <button key={fn} onClick={closeAfter(() => { setDraft(`=${fn}(${colName(active.col)}1:${colName(active.col)}${Math.max(1, active.row - 1)})`); setEditing(true); })}>{fn}</button>)}
    </> : tab === '数据' ? <>
     <button onClick={closeAfter(() => mutate(sh => {
      const values = [];
      for (let r = bounds.r1; r <= bounds.r2; r++) { const row = []; for (let c = bounds.c1; c <= bounds.c2; c++) row.push(structuredClone(sh.getCell(r, c).value)); values.push(row); }
      values.sort((a, b) => String(a[0] ?? '').localeCompare(String(b[0] ?? ''), 'zh-CN', { numeric: true }));
      values.forEach((row, i) => row.forEach((v, j) => { sh.getCell(bounds.r1 + i, bounds.c1 + j).value = v; }));
     }))}>选区升序排序</button>
     <button onClick={closeAfter(() => mutate(sh => { sh.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sh.rowCount), column: Math.max(1, sh.columnCount) } }; }))}>设置筛选区域</button>
    </> : tab === '页面布局' ? <>
     <button onClick={closeAfter(() => mutate(sh => { sh.pageSetup = { ...sh.pageSetup, orientation: sh.pageSetup.orientation === 'landscape' ? 'portrait' : 'landscape' }; }))}>切换纵向／横向</button>
     <button onClick={closeAfter(() => mutate(sh => { sh.pageSetup = { ...sh.pageSetup, printArea: `${colName(bounds.c1)}${bounds.r1}:${colName(bounds.c2)}${bounds.r2}` }; }))}>设置打印区域</button>
    </> : tab === '审阅' ? <>
     <button onClick={closeAfter(() => setShowFind(true))}>查找</button>
     <button onClick={closeAfter(() => each(c => { c.note = '已审阅'; }))}>标记已审阅</button>
     <button onClick={closeAfter(() => each(c => { c.note = ''; }))}>移除批注</button>
    </> : tab === '视图' ? <>
     <button onClick={closeAfter(() => setShowGrid(!showGrid))}>{showGrid ? '隐藏' : '显示'}网格线</button>
     <button onClick={closeAfter(() => mutate(sh => { sh.views = [{ state: 'frozen', ySplit: 1 }]; grid.current?.scrollTo({ top: 0 }); }))}>冻结首行</button>
     <button onClick={closeAfter(() => mutate(sh => { sh.views = [{ state: 'normal' }]; }))}>取消冻结</button>
     <button onClick={closeAfter(() => setZoom(100))}>恢复 100%</button>
    </> : <span>双击编辑 · Enter 确认 · Shift+方向键选区 · 支持粘贴、公式和 XLSX 导出</span>}
   </div>}
  </div>
  <div className="ss-formula">
   <span>{colName(active.col)}{active.row}<ChevronDown size={12} /></span>
   <i>ƒx</i>
   <input aria-label="单元格公式或内容" value={draft} onChange={e => { setDraft(e.target.value); setEditing(true); }} onBlur={commit} onKeyDown={e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); grid.current?.focus(); }
    if (e.key === 'Escape') { setDraft(cellInput(cell)); setEditing(false); grid.current?.focus(); }
   }} />
  </div>
  {showFind && <form className="ss-find" onSubmit={e => { e.preventDefault(); findNext(); }}>
   <Search size={14} />
   <input autoFocus placeholder="查找单元格" aria-label="查找单元格" value={find} onChange={e => setFind(e.target.value)} />
   <button>查找下一个</button>
   <button type="button" aria-label="关闭查找" onClick={() => setShowFind(false)}><X size={14} /></button>
  </form>}
  {error && <p className="ss-error" role="alert">{error}<button onClick={() => { pending.current = true; persist(); }}>重试保存</button></p>}
  <div ref={grid} className={`ss-grid${showGrid ? '' : ' no-grid'}`} role="grid" aria-label="工作表单元格" aria-rowcount={rows} aria-colcount={cols} tabIndex={0}
   onScroll={e => setTop(e.currentTarget.scrollTop)}
   onCopy={e => {
    if (editing) return;
    const values = [];
    for (let r = bounds.r1; r <= bounds.r2; r++) { const row = []; for (let c = bounds.c1; c <= bounds.c2; c++) row.push(cellInput(sheet.getCell(r, c))); values.push(row.join('\t')); }
    e.clipboardData.setData('text/plain', values.join('\n'));
    e.preventDefault();
   }}
   onPaste={e => { if (editing) return; e.preventDefault(); const text = e.clipboardData.getData('text/plain'); mutate(sh => pasteCells(sh, active.row, active.col, text)); }}
   onKeyDown={e => {
    if (editing) return;
    if (e.target !== e.currentTarget) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); setAnchor({ row: 1, col: 1 }); setActive({ row: Math.max(1, sheet.actualRowCount), col: Math.max(1, sheet.actualColumnCount) }); return; }
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Tab'].includes(e.key)) {
     e.preventDefault();
     move(active.row + (e.key === 'ArrowDown' || e.key === 'Enter' ? 1 : e.key === 'ArrowUp' ? -1 : 0), active.col + (e.key === 'ArrowRight' || e.key === 'Tab' ? 1 : e.key === 'ArrowLeft' ? -1 : 0), e.shiftKey);
    } else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); each(c => { c.value = null; }); }
    else if (e.key === 'F2') { e.preventDefault(); setEditing(true); }
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); setDraft(e.key); setEditing(true); }
   }}>
   <table style={{ zoom: zoom / 100 } as CSSProperties}>
    <colgroup>{Array.from({ length: cols }, (_, i) => <col key={i} style={{ width: (sheet.getColumn(i + 1).width || 18) * 7 }} />)}</colgroup>
    <thead>
     <tr>
      <th className="ss-corner" />
      {Array.from({ length: cols }, (_, i) => <th key={i}><button onClick={() => { setAnchor({ row: 1, col: i + 1 }); setActive({ row: Math.max(1, sheet.rowCount), col: i + 1 }); }}>{colName(i + 1)}</button></th>)}
     </tr>
    </thead>
    <tbody>
     {start > 1 && <tr aria-hidden="true"><td colSpan={cols + 1} style={{ height: (start - 1) * 38, padding: 0, border: 0 }} /></tr>}
     {Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => {
      const r = start + index;
      return <tr key={r} className={r === 1 && sheet.views?.some(v => v.state === 'frozen' && v.ySplit) ? 'ss-frozen-row' : undefined}>
       <th><button onClick={() => { setAnchor({ row: r, col: 1 }); setActive({ row: r, col: Math.max(1, sheet.columnCount) }); }}>{r}</button></th>
       {Array.from({ length: cols }, (_, i) => {
        const c = i + 1;
        const current = sheet.getCell(r, c);
        if (current.isMerged && current.master.address !== current.address) return null;
        const merged = sheet.model.merges?.map(range => range.split(':').map(address => sheet.getCell(address))).find(([first]) => first.address === current.address);
        const colSpan = merged ? Number(merged[1].col) - c + 1 : 1;
        const rowSpan = merged ? Number(merged[1].row) - r + 1 : 1;
        const isActive = r === active.row && c === active.col;
        const selected = r >= bounds.r1 && r <= bounds.r2 && c >= bounds.c1 && c <= bounds.c2;
        const fill = current.fill?.type === 'pattern' ? current.fill.fgColor?.argb : undefined;
        const style: CSSProperties = {
         fontWeight: current.font?.bold ? 600 : 400,
         fontStyle: current.font?.italic ? 'italic' : undefined,
         textDecoration: current.font?.underline ? 'underline' : undefined,
         fontSize: (current.font?.size || 11) * 1.2,
         fontFamily: current.font?.name,
         color: current.font?.color?.argb ? '#' + current.font?.color.argb.slice(-6) : undefined,
         backgroundColor: fill ? '#' + fill.slice(-6) : undefined,
         textAlign: current.alignment?.horizontal as CSSProperties['textAlign'],
         whiteSpace: current.alignment?.wrapText ? 'normal' : 'nowrap',
        };
        return <td role="gridcell" colSpan={colSpan} rowSpan={rowSpan} aria-selected={selected} aria-label={colName(c) + r} key={c} className={`${selected ? 'selected ' : ''}${isActive ? 'current' : ''}`} style={style}
         onMouseDown={e => {
          if ((e.target as HTMLElement).tagName === 'INPUT') return;
          if (editing && !isActive) commit();
          move(r, c, e.shiftKey);
          grid.current?.focus();
         }}
         onMouseEnter={e => { if (e.buttons === 1 && !editing) setActive({ row: r, col: c }); }}
         onDoubleClick={() => setEditing(true)}>
         {editing && isActive
          ? <input autoFocus size={1} aria-label={`编辑 ${colName(c)}${r}`} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => {
           if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); commit(); move(r + (e.key === 'Enter' ? 1 : 0), c + (e.key === 'Tab' ? 1 : 0)); grid.current?.focus(); }
           if (e.key === 'Escape') { setDraft(cellInput(current)); setEditing(false); grid.current?.focus(); }
          }} />
          : cellText(wb.current!, sheet, current.address)}
        </td>;
       })}
      </tr>;
     })}
     {end < rows && <tr aria-hidden="true"><td colSpan={cols + 1} style={{ height: (rows - end) * 38, padding: 0, border: 0 }} /></tr>}
    </tbody>
   </table>
  </div>
  <footer className="ss-footer">
   <nav aria-label="工作表">
    {wb.current!.worksheets.map(sh => <button key={sh.id} className={sh.id === sheetId ? 'active' : ''} onClick={() => { commit(); setSheetId(sh.id); move(2, 1); }} onDoubleClick={() => { setSheetName(sh.name); setRenaming(true); }}>{sh.name}</button>)}
    {tool('添加工作表', <Plus size={14} />, () => mutate(() => { setSheetId(wb.current!.addWorksheet('工作表' + (wb.current!.worksheets.length + 1)).id); }))}
   </nav>
   <span role="status">{status}</span>
   <label>缩放<input type="range" min="50" max="150" step="10" value={zoom} onChange={e => setZoom(Number(e.target.value))} />{zoom}%</label>
  </footer>
  {renaming && <form className="ss-find" onSubmit={e => { e.preventDefault(); rename(); }}>
   <input autoFocus aria-label="工作表名称" value={sheetName} onChange={e => setSheetName(e.target.value)} />
   <button disabled={!sheetName.trim()}>重命名</button>
   <button type="button" onClick={() => setRenaming(false)}>取消</button>
   <button type="button" disabled={wb.current!.worksheets.length < 2} onClick={() => { const id = sheetId; mutate(() => { wb.current!.removeWorksheet(id); setSheetId(wb.current!.worksheets[0].id); }); setRenaming(false); }}>删除工作表</button>
  </form>}
 </section>;
}
function sheetToDelimited(sheet: Worksheet, delimiter: string) {
 const rows: string[] = [];
 sheet.eachRow({ includeEmpty: true }, row => {
  const values: string[] = [];
  for (let c = 1; c <= sheet.columnCount; c++) {
   const v = cellInput(row.getCell(c));
   values.push(/["\r\n\t,]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  }
  rows.push(values.join(delimiter));
 });
 return rows.join('\r\n');
}
