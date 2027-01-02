// Browser integration benchmark (isolated synthetic accounts; never production).
// Run after npm run build, with backend npm ci + playwright install chromium.
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { chromium } = require('../../backend/node_modules/playwright');
const { fixture, scopePayload, roles } = require('../../backend/benchmarks/catalogue.cjs');
const { pageCatalogue } = require('../../backend/CataloguePage');
const { canAccess } = require('../../backend/AccessPolicy');

const baseURL = 'http://localhost:3000';
const origin = baseURL;
const preview = spawn(process.execPath, ['node_modules/vite/bin/vite.js','preview','--host','localhost','--port','3000','--strictPort'], {
  cwd: require('node:path').resolve(__dirname, '..'), stdio: 'inherit'
});
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
async function ready() {
  for(let i=0;i<80;i++) {
    if(preview.exitCode!==null) throw new Error('Preview exited before serving');
    try { if((await fetch(origin)).ok)return; } catch {}
    await wait(250);
  }
  throw new Error('Preview did not start');
}
const raw = fixture();
async function run(browser, user, profile, iteration) {
  const viewport = profile === 'mobile' ? {width:390,height:844} : {width:1440,height:900};
  const context = await browser.newContext({viewport, deviceScaleFactor:1, isMobile:profile==='mobile', hasTouch:profile==='mobile', reducedMotion:'reduce'});
  const page = await context.newPage();
  const errors = [], reads = [];
  const account = {...user,id:user.role==='admin'?1:2,username:'fixture-'+user.role};
  const payload = scopePayload(raw, account);
  const session = {token:'fixture-session-'+user.role,user:account,cacheScope:'fixture-scope-'+user.role};
  page.on('pageerror',error=>errors.push(error.message));
  // Prevent network activity outside this isolated benchmark. Actual catalogue
  // logic and role scope are real; API transport/credentials are fixtures.
  await page.route('**/*', async route => {
    const req=route.request(), url=new URL(req.url());
    if(url.origin!==origin) return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const json=(data,status=200)=>route.fulfill({status,json:data});
    const path=url.pathname.slice(4), method=req.method();
    if(path==='/auth/login' && method==='POST') {
      const input=req.postDataJSON();
      return input?.username===account.username && input?.password==='fixture-pass'
        ? json(session) : json({error:'Invalid credentials'},401);
    }
    if(path==='/health')return json({database:'online'});
    if(req.headers()['x-atlas-token']!==session.token)return json({code:'ATLAS_SESSION_INVALID'},401);
    if(path==='/auth/me')return json(session);
    if(path==='/auth/logout')return json({success:true});
    if(!canAccess(account,method,path))return json({error:'Forbidden'},403);
    if(path==='/play/overview'||path==='/amazon/overview') {
      const q=Object.fromEntries(url.searchParams), platform=path.split('/')[1];
      const start=performance.now();
      const data=pageCatalogue(payload,platform,q,user.role==='admin');
      reads.push({platform,q,rows:data.games.length,total:data.pagination.total,serverMs:performance.now()-start,bytes:Buffer.byteLength(JSON.stringify(data))});
      return json(data);
    }
    if(path==='/play/live-status')return json({playScan:{running:false},countryQueue:{running:false}});
    if(path==='/play/sheet-import-status'||path==='/scan-status'||path==='/amazon/scan-status')return json({running:false,state:'idle'});
    if(path==='/stats')return json({competitors:payload.lists.length,accounts:payload.publishers.length,games:payload.games.length});
    if(path==='/workspace-search')return json({games:[],publishers:[],competitors:[]});
    if(path==='/settings')return json({});
    if(path==='/collections')return json([]);
    if(path.includes('/country-')||path.includes('status'))return json({running:false,results:[]});
    return json([]);
  });
  try {
    const coldStart=performance.now();
    await page.goto(origin+'/playstore');
    await page.getByRole('heading',{name:'Sign in to Atlas'}).waitFor();
    const loginMs=performance.now()-coldStart;
    await page.getByLabel('Username').fill(account.username);
    await page.getByLabel('Password',{exact:true}).fill('wrong');
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'Invalid credentials'}).waitFor();
    await page.getByLabel('Password',{exact:true}).fill('fixture-pass');
    const signInStart=performance.now();
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    const search=page.getByPlaceholder('Search title, package, publisher...');
    await search.waitFor();
    const visibleRows=profile==='mobile'?page.locator('.mobile-game-row'):page.locator('table.research-play tbody tr');
    await visibleRows.first().waitFor();
    const firstPaintMs=performance.now()-signInStart;
    const first=reads.find(r=>r.platform==='play');
    assert.equal(first.rows,profile==='mobile'?40:100);
    assert.equal(await page.getByText('Rare Hidden Atlas Gem',{exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'Import & Scan'}).count()>0,user.role==='admin');
    const times=[];
    for(const query of ['Rare Hidden Atlas Gem','com.atlas.fixture.g6816','Rare Hidden Atlas Gem']) {
      const start=performance.now();
      const priorReads=reads.filter(r=>r.q.q===query).length;
      const nextResponse=page.waitForResponse(response=>{
        const url=new URL(response.url());
        return url.pathname==='/api/play/overview'&&url.searchParams.get('q')===query&&response.ok();
      });
      await search.fill(query);
      await nextResponse;
      await page.getByText('Rare Hidden Atlas Gem',{exact:true}).first().waitFor();
      // Measure completion for the exact query, not an already displayed row.
      await page.getByText('Updating catalogue results…',{exact:true}).waitFor({state:'hidden'});
      assert.ok(reads.filter(r=>r.q.q===query&&r.rows>=1).length>priorReads);
      times.push(performance.now()-start);
    }
    await search.fill('definitely no matching atlas fixture');
    await page.getByText('No titles match the selected filters.',{exact:true}).waitFor();
    await search.fill('');
    await page.getByRole('button',{name:profile==='mobile'?'Load 40 more':'Show +150 More',exact:true}).waitFor({state:'visible'});
    const moreResponse=page.waitForResponse(response=>{
      const url=new URL(response.url());return url.pathname==='/api/play/overview'&&Number(url.searchParams.get('offset'))===(profile==='mobile'?40:100)&&response.ok();
    });
    await page.getByRole('button',{name:profile==='mobile'?'Load 40 more':'Show +150 More',exact:true}).click();
    await moreResponse;
    await page.waitForFunction(()=>!document.body.textContent.includes('Loading more titles…'));
    assert.ok(reads.some(r=>Number(r.q.offset)===(profile==='mobile'?40:100)));
    assert.equal(errors.length,0,errors.join('\n'));
    // Test cold authenticated reload with validated stored session (no new login).
    const reloadStart=performance.now();
    await page.reload();
    await page.getByPlaceholder('Search title, package, publisher...').waitFor();
    await visibleRows.first().waitFor();
    const reloadMs=performance.now()-reloadStart;
    assert.equal(errors.length,0,errors.join('\n'));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Horizontal viewport overflow');
    const amazonLink=page.locator('a[href="/amazon"]:visible').first();
    await amazonLink.click();
    const amazonSearch=page.getByPlaceholder('Search title, ASIN, account...');
    await amazonSearch.waitFor();
    const amazonRows=profile==='mobile'?page.locator('.mobile-game-row'):page.locator('table.research-amazon tbody tr');
    await amazonRows.first().waitFor();
    assert.equal(reads.find(r=>r.platform==='amazon').rows,profile==='mobile'?40:150);
    const amazonResponse=page.waitForResponse(response=>{
      const url=new URL(response.url());return url.pathname==='/api/amazon/overview'&&url.searchParams.get('q')==='ATLAS0'&&response.ok();
    });
    const amazonStart=performance.now();
    await amazonSearch.fill('ATLAS0');
    await amazonResponse;
    await page.getByText('Game 0',{exact:true}).first().waitFor();
    const amazonSearchMs=performance.now()-amazonStart;
    assert.equal(errors.length,0,errors.join('\n'));
    return {role:user.role,profile,iteration,loginMs,firstPaintMs,reloadMs,searchMs:times,
      firstPageRows:first.rows,firstPageBytes:first.bytes,amazonSearchMs,requests:reads.length};
  } catch (error) {
    console.error('Fixture failure:',user.role,profile,iteration, 'page errors:',errors,
      'recent catalogue reads:',JSON.stringify(reads.slice(-8)),
      'visible body:',(await page.locator('body').innerText().catch(()=> '')).slice(0,1200));
    throw error;
  } finally { await context.close(); }
}

(async()=>{
  let browser;
  try {
    await ready();
    browser=await chromium.launch({headless:true});
    const reports=[];
    for(const user of roles)for(const profile of ['desktop','mobile'])for(let i=1;i<=3;i++) {
      const result=await run(browser,user,profile,i);
      reports.push(result);console.log(JSON.stringify(result));
    }
    const median=arr=>Math.round(arr.sort((a,b)=>a-b)[Math.floor(arr.length/2)]);
    const summary=[];
    for(const user of roles)for(const profile of ['desktop','mobile']) {
      const group=reports.filter(r=>r.role===user.role&&r.profile===profile);
      summary.push({role:user.role,profile,loginMedianMs:median(group.map(r=>r.loginMs)),
        firstCatalogueMedianMs:median(group.map(r=>r.firstPaintMs)),
        authenticatedReloadMedianMs:median(group.map(r=>r.reloadMs)),
        searchMedianMs:median(group.flatMap(r=>r.searchMs)),amazonSearchMedianMs:median(group.map(r=>r.amazonSearchMs)),firstPageRows:group[0].firstPageRows});
    }
    console.log('Authenticated fixture benchmark summary:\n'+JSON.stringify(summary,null,2));
    if(process.env.GITHUB_STEP_SUMMARY) require('node:fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      '### Authenticated catalogue fixture benchmark (ms)\n\n| Role | Profile | Login | First catalogue | Authenticated reload | Play search | Amazon search | Rows |\n|---|---|---:|---:|---:|---:|---:|---:|\n'+
      summary.map(s=>`| ${s.role} | ${s.profile} | ${s.loginMedianMs} | ${s.firstCatalogueMedianMs} | ${s.authenticatedReloadMedianMs} | ${s.searchMedianMs} | ${s.amazonSearchMedianMs} | ${s.firstPageRows} |`).join('\n')+'\n');
  } finally { await browser?.close();preview.kill(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
