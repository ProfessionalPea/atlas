import { useRef } from "react";
import { clampWidth, widthVar } from "./catalogueWidths.js";

export function CatalogueColGroup({ specs }) {
  // Hidden cells are display:none; only the matching visible columns occupy slots.
  return <colgroup>{specs.map(spec=><col key={spec.key} style={{width:`var(${widthVar(spec.key)})`}} />)}</colgroup>;
}

export function CatalogueHeader({ column, sizing, children, ...props }) {
  const spec=sizing.specs.find(s=>s.key===column);
  const drag=useRef(null);
  function snapshot(table) {
    const widths={};
    for(const header of table.querySelectorAll("thead th[data-column-key]")){
      const visible=sizing.specs.find(s=>s.key===header.dataset.columnKey);
      if(visible)widths[visible.key]=clampWidth(visible,header.getBoundingClientRect().width);
    }
    return widths;
  }
  function preview(table,widths){
    let total=0;
    for(const s of sizing.specs){
      const w=clampWidth(s,widths[s.key]);table.style.setProperty(widthVar(s.key),w+"px");total+=w;
    }
    table.style.setProperty("--atlas-table-width",total+"px");
  }
  function start(event){
    if(event.button!==0||!spec)return;
    event.preventDefault();event.stopPropagation();
    const table=event.currentTarget.closest("table");
    if(!table)return;
    const original=snapshot(table);
    drag.current={table,original,latest:original,total:Object.values(original).reduce((a,b)=>a+b,0),start:event.clientX,pointer:event.pointerId,moved:false};
    event.currentTarget.setPointerCapture(event.pointerId);
    table.dataset.resizing="true";
    preview(table,original);
  }
  function move(event){
    const d=drag.current;if(!d||d.pointer!==event.pointerId)return;
    const next=clampWidth(spec,d.original[column]+event.clientX-d.start);
    d.moved=d.moved||next!==d.original[column];
    d.latest={...d.original,[column]:next};
    // One column and the table total change per move, without re-rendering rows.
    d.table.style.setProperty(widthVar(column),next+"px");
    d.table.style.setProperty("--atlas-table-width",d.total+next-d.original[column]+"px");
  }
  function finish(event,cancel=false){
    const d=drag.current;if(!d||d.pointer!==event.pointerId)return;
    event.stopPropagation();drag.current=null;
    delete d.table.dataset.resizing;
    if(cancel||!d.moved)preview(d.table,sizing.widths);
    else sizing.setWidths({...sizing.widths,...d.latest});
    if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
  }
  return <th {...props} data-column-key={column}>
    {children}
    {spec&&spec.min!==spec.max&&<span
      className="atlas-column-resize" role="separator" aria-orientation="vertical"
      aria-label={`Resize ${spec.label} column`} title="Drag to resize · Double-click to reset"
      aria-valuemin={spec.min} aria-valuemax={spec.max} aria-valuenow={clampWidth(spec,sizing.widths[column])}
      tabIndex={0}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={event=>finish(event,true)} onLostPointerCapture={event=>finish(event,true)}
      onClick={event=>event.stopPropagation()}
      onDoubleClick={event=>{event.preventDefault();event.stopPropagation();sizing.setWidths({...sizing.widths,[column]:spec.width});}}
      onKeyDown={event=>{
        if(!['ArrowLeft','ArrowRight','Home'].includes(event.key))return;
        event.preventDefault();event.stopPropagation();
        if(event.key==='Home'){sizing.setWidths({...sizing.widths,[column]:spec.width});return;}
        const table=event.currentTarget.closest("table");
        const current=snapshot(table);
        const next=clampWidth(spec,current[column]+(event.key==='ArrowRight'?1:-1)*(event.shiftKey?40:12));
        sizing.setWidths({...sizing.widths,...current,[column]:next});
      }}
    />}
  </th>;
}
