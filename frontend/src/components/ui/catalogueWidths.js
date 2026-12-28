// Pixel widths are presentation preferences only; they never enter API queries.
const col=(key,label,width,min,max=720)=>({key,label,width,min,max});
export const PLAY_WIDTHS=[
  col("selection","Select",36,36,36),col("game","Game",400,280,850),
  col("account","Account",150,104),col("competitor","Competitor",208,120),
  col("status","Status",112,105),col("installs","Installs",154,136),
  col("rating","Rating & reviews",144,128),col("countries","Countries",120,104),
  col("release","Original release",132,115),col("updated","Last updated",132,115),
  col("actions","Actions",80,66,220)
];
export const AMAZON_WIDTHS=[
  col("game","Game",400,230,850),col("account","Account",220,115),
  col("pricing","Pricing",118,95),col("price","Price",115,90),
  col("rating","Rating",108,90),col("reviews","Reviews",120,98),
  col("release","Launch date",145,115)
];
export const clampWidth=(spec,value)=>Number.isFinite(value)?Math.round(Math.max(spec.min,Math.min(spec.max,value))):spec.width;
export const widthVar=key=>"--atlas-col-"+key;
export const specsFor=store=>store==="play"?PLAY_WIDTHS:AMAZON_WIDTHS;
export function validWidths(store,raw){
  const result={};
  for(const spec of specsFor(store)) {
    if(typeof raw?.[spec.key]==="number"&&Number.isFinite(raw[spec.key]))result[spec.key]=clampWidth(spec,raw[spec.key]);
  }
  return result;
}
export function visibleSpecs(store,hidden=[],admin=false){
  return specsFor(store).filter(spec=>!(store==='play'&&!admin&&['selection','actions'].includes(spec.key))&&!(!['selection','game','actions'].includes(spec.key)&&hidden.includes(spec.label)));
}
export function widthStyle(specs,widths){
  const style={};
  let total=0;
  for(const spec of specs){
    const size=clampWidth(spec,widths[spec.key]);
    style[widthVar(spec.key)]=size+"px";total+=size;
  }
  return {...style,"--atlas-table-width":total+"px"};
}
