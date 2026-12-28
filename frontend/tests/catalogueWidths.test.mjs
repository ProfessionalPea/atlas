import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {visibleSpecs, validWidths, widthStyle, specsFor} from "../src/components/ui/catalogueWidths.js";

test("Play reader has no admin selection/action width slots, both catalogues respect hidden columns",()=>{
  assert.deepEqual(visibleSpecs("play",["Account","Countries"],false).map(x=>x.key),["game","competitor","status","installs","rating","release","updated"]);
  assert.deepEqual(visibleSpecs("play",["Account"],true).map(x=>x.key),["selection","game","competitor","status","installs","rating","countries","release","updated","actions"]);
  assert.deepEqual(visibleSpecs("amazon",["Pricing","Reviews"],true).map(x=>x.key),["game","account","price","rating","release"]);
});
test("saved widths are bounded, malformed values safely ignored, hidden columns omit width contribution",()=>{
  const saved=validWidths("play",{selection:600,game:9999,account:0,pricing:200,rating:NaN,updated:"140"});
  assert.deepEqual(saved,{selection:36,game:850,account:104});
  const specs=visibleSpecs("play",["Account"],false);
  const style=widthStyle(specs,saved);
  assert.equal(style["--atlas-col-game"],"850px");
  assert.equal(style["--atlas-col-account"],undefined);
  assert.equal(style["--atlas-table-width"],specs.reduce((n,x)=>n+(saved[x.key]??x.width),0)+"px");
  assert.equal(widthStyle(specsFor("amazon"),{})["--atlas-col-game"],"400px");
});
test("all headers match declared order, and reset and keyboard interactions are available",()=>{
  for(const [file,store] of [["PlayStoreIntelligenceView.jsx","play"],["AmazonIntelligenceView.jsx","amazon"]]){
    const source=readFileSync(new URL("../src/"+file,import.meta.url),"utf8");
    assert.deepEqual([...source.matchAll(/<CatalogueHeader sizing=\{columns.sizing\} column="([^"]+)"/g)].map(x=>x[1]),specsFor(store).map(x=>x.key));
    assert.match(source,/<CatalogueColGroup specs=\{columns.sizing.specs\}/);
  }
  const header=readFileSync(new URL("../src/components/ui/CatalogueColumns.jsx",import.meta.url),"utf8");
  assert.match(header,/setPointerCapture/);assert.match(header,/onPointerCancel/);assert.match(header,/onDoubleClick/);assert.match(header,/onKeyDown/);
});
