import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { descendants, type DropPosition, type LibraryNode } from './model';

type Target={id:string|null;position:DropPosition};
export function useTreeDrag(nodes:LibraryNode[],visible:boolean,expand:(id:string)=>void,drop:(source:string,id:string|null,position:DropPosition)=>void){
 const preview=useRef<HTMLDivElement>(null);
 const cancel=useRef<(()=>void)|undefined>(undefined);
 const [dragging,setDragging]=useState<LibraryNode|null>(null);
 const [dropTarget,setDropTarget]=useState<Target|null>(null);
 useEffect(()=>()=>cancel.current?.(),[visible]);

 function startDrag(event:ReactPointerEvent<HTMLDivElement>,source:LibraryNode){
  if(event.button!==0||!event.isPrimary||(event.target as Element).closest('.lb-small'))return;
  const tree=event.currentTarget.closest<HTMLElement>('.lb-tree')!;
  const {clientX:startX,clientY:startY,pointerId}=event;
  let x=startX,y=startY,active=false,frame=0,timer=0;
  let target:Target|null=null;
  const forbidden=descendants(nodes,source.id);
  const listeners=new AbortController();
  const options={signal:listeners.signal};

  function hit():Target|null{
   const el=document.elementFromPoint(x,y);
   if(!el||!tree.contains(el))return null;
   const item=el.closest<HTMLElement>('[data-node-id]');
   if(!item){
    const first=tree.querySelector<HTMLElement>('[data-node-id]');
    if(first&&y<first.getBoundingClientRect().top)return forbidden.has(first.dataset.nodeId!)?null:{id:first.dataset.nodeId!,position:'before'};
    return {id:null,position:'inside'};
   }
   const id=item.dataset.nodeId!;
   if(forbidden.has(id))return null;
   const rect=item.firstElementChild!.getBoundingClientRect();
   const ratio=(y-rect.top)/rect.height;
   const firstChild=item.querySelector<HTMLElement>('[data-node-id]');
   if(firstChild&&ratio>.75){
    const child=firstChild.dataset.nodeId!;
    return forbidden.has(child)?null:{id:child,position:'before'};
   }
   const inside=item.hasAttribute('aria-expanded')&&ratio>=.25&&ratio<=.75;
   return {id,position:inside?'inside':ratio<.5?'before':'after'};
  }
  function update(){
   const next=hit();
   if(next?.id===target?.id&&next?.position===target?.position)return;
   target=next;
   setDropTarget(next);
   clearTimeout(timer);
   const id=next?.id;
   if(id&&next.position==='inside'&&document.elementFromPoint(x,y)?.closest('[data-node-id]')?.getAttribute('aria-expanded')==='false'){
    timer=window.setTimeout(()=>expand(id),550);
   }
  }
  function scroll(){
   frame=0;
   const rect=tree.getBoundingClientRect();
   if(x<rect.left||x>rect.right||y<rect.top||y>rect.bottom)return;
   const delta=y<rect.top+32?-8:y>rect.bottom-32?8:0;
   const old=tree.scrollTop;
   tree.scrollTop+=delta;
   if(tree.scrollTop!==old){update();frame=requestAnimationFrame(scroll);}
  }
  function move(e:PointerEvent){
   if(e.pointerId!==pointerId)return;
   x=e.clientX;y=e.clientY;
   if(!active){
    if(Math.hypot(x-startX,y-startY)<5)return;
    tree.setPointerCapture(pointerId);
    active=true;
    setDragging(source);
   }
   preview.current!.style.transform=`translate(${x+12}px,${Math.min(y+12,innerHeight-40)}px)`;
   update();
   if(!frame)frame=requestAnimationFrame(scroll);
  }
  function stop(){
   listeners.abort();
   cancel.current=undefined;
   clearTimeout(timer);
   cancelAnimationFrame(frame);
   if(tree.hasPointerCapture(pointerId))tree.releasePointerCapture(pointerId);
   if(active){setDragging(null);setDropTarget(null);}
  }
  cancel.current=stop;
  window.addEventListener('pointermove',move,options);
  window.addEventListener('pointerup',e=>{
   if(e.pointerId!==pointerId)return;
   x=e.clientX;y=e.clientY;
   const end=active?hit():null;
   stop();
   if(end)drop(source.id,end.id,end.position);
  },options);
  window.addEventListener('keydown',e=>{if(e.key==='Escape')stop();},options);
  window.addEventListener('pointercancel',stop,options);
  tree.addEventListener('lostpointercapture',e=>{if(e.target===tree)stop();},options);
  window.addEventListener('blur',stop,options);
 }
 return {dragging,dropTarget,preview,startDrag};
}
