import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';
import { folderAncestors, orderedChildren, type LibraryNode } from './model';

export default function FolderCascader({nodes,value,onChange}:{nodes:LibraryNode[];value:string;onChange:(id:string)=>void}) {
 const root=useRef<HTMLDivElement>(null);
 const trigger=useRef<HTMLButtonElement>(null);
 const [open,setOpen]=useState(false);
 const selected=nodes.find(n=>n.id===value);
 const path=selected?[...folderAncestors(nodes,value),selected]:[];
 const [branch,setBranch]=useState<string[]>([]);
 const columns=[null,...branch].map(parent=>orderedChildren(nodes,parent));
 const close=()=>{setOpen(false);trigger.current?.focus();};
 useEffect(()=>{
  if(!open)return;
  const outside=(e:PointerEvent)=>{if(!root.current?.contains(e.target as Node))setOpen(false);};
  document.addEventListener('pointerdown',outside);
  return ()=>document.removeEventListener('pointerdown',outside);
 },[open]);
 useEffect(()=>{
  const column=root.current?.querySelector('.lb-cascade-column:last-child');
  (column?.querySelector<HTMLButtonElement>('[aria-pressed=true]')??column?.querySelector('button'))?.focus();
 },[open,branch]);
 const choose=(id:string)=>{onChange(id);close();};
 const title=['我的资料库',...path.map(n=>n.title)].join(' / ');
 return <div className="lb-location" ref={root} onKeyDown={e=>{
  if(open&&e.key==='Escape'){e.preventDefault();e.stopPropagation();close();}
 }}>
  <button type="button" className="lb-location-trigger" ref={trigger} aria-label="目标文件夹" title={title} aria-expanded={open} onClick={()=>{setBranch(path.slice(0,-1).map(n=>n.id));setOpen(!open);}}><Folder size={16}/><span>{title}</span><ChevronDown size={16}/></button>
  {open&&<div className="lb-cascade">{columns.map((items,level)=><div className="lb-cascade-column" key={branch[level-1]??''}>
   {level===0&&<button type="button" aria-pressed={!value} onClick={()=>choose('')}>我的资料库</button>}
   {items.map(item=><div key={item.id} className={branch[level]===item.id?'active':''}>
    <button type="button" title={item.title} aria-pressed={item.id===value} onClick={()=>choose(item.id)}>{item.title}</button>
    {nodes.some(n=>n.parentId===item.id)&&<button type="button" aria-label={`展开 ${item.title}`} aria-expanded={branch[level]===item.id} onClick={()=>setBranch([...branch.slice(0,level),item.id])}><ChevronRight size={15}/></button>}
   </div>)}
  </div>)}</div>}
 </div>;
}
