const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib'),assert=require('node:assert/strict');
const dist=path.resolve(__dirname,'../dist');
const manifest=JSON.parse(fs.readFileSync(path.join(dist,'.vite/manifest.json'),'utf8'));
const visited=new Set(), files=new Set();
function visit(key){
  if(visited.has(key))return;visited.add(key);
  const entry=manifest[key];assert.ok(entry,`Missing manifest entry: ${key}`);
  files.add(entry.file);for(const css of entry.css||[])files.add(css);
  for(const imported of entry.imports||[])visit(imported);
}
visit('index.html');
let js=0,css=0;
for(const file of files){
  const bytes=zlib.gzipSync(fs.readFileSync(path.join(dist,file))).length;
  if(file.endsWith('.js'))js+=bytes;
  if(file.endsWith('.css'))css+=bytes;
}
assert.ok(![...visited].some(k=>/WorkspaceEntry|PlayStoreIntelligenceView|AmazonIntelligenceView/.test(k)));
assert.ok(js<=110*1024,`Anonymous JavaScript exceeds budget: ${js} bytes`);
assert.ok(css<=20*1024,`Anonymous CSS exceeds budget: ${css} bytes`);
console.log('Anonymous entry gzip bytes:',{js,css,total:js+css});
