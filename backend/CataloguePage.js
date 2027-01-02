const { expiredCatalogue } = require('./CatalogueSnapshots');
const { countAllCountryCandidates } = require('./CountryBatchScope');
const { isAndroidPackageName } = require('./AndroidPackage');
const { storeUpdateDate, updateWindow, matchesUpdateWindow } = require('./GameUpdateDate');
// Paginate the already permission-scoped canonical catalogue. Search and all
// filters/sorts run BEFORE slicing. The scoped snapshot stays server-side;
// legacy overview consumers keep their existing response contract.
const GAME_CATEGORIES = new Set(['game','games','simulation','puzzle','role playing','strategy','action','adventure','casual','sports','racing','arcade','board','card','trivia','word','casino','music games','educational games']);
const indexCache = new WeakMap();
let revisionCounter = 0;
const boot = Date.now().toString(36);
const asString = (value, fallback = '') => typeof value === 'string' ? value : fallback;
const num = value => Number(value) || 0;
const dateMs = value => value ? new Date(value).getTime() : NaN;
const isGame = row => {
  const category = String(row.category || '').trim().toLowerCase();
  return !category || category.includes('game') || GAME_CATEGORIES.has(category);
};
const suspended = row => Boolean(row.is_suspended) || row.release_status === 'SUSPENDED';
const republished = row => !suspended(row) && Boolean(row.was_previously_suspended || row.republished_at || num(row.republish_count) > 0);
function releaseStatus(row) {
  if (suspended(row)) return 'SUSPENDED';
  const scan = row.country_scan || {};
  if (row.release_status === 'PRE_REGISTERED' || row.pricing === 'tba' || row.price_status === 'PRICE_TBA' || (num(scan.preRegisterCount) > 0 && num(scan.liveCount) === 0)) return 'PRE_REGISTERED';
  if (num(scan.earlyAccessCount) > 0 && num(scan.liveCount) === 0) return 'EARLY_ACCESS';
  return 'LIVE';
}
function getIndex(payload, platform) {
  const existing = indexCache.get(payload)?.[platform];
  if (existing) return existing;
  const publishers = new Map(payload.publishers.map(p => [p.publisher_name, p]));
  const lists = new Map(payload.lists.map(l => [Number(l.id), l.name]));
  const categories = { games: 0, apps: 0, total: payload.games.length };
  const publisherCounts = new Map(), suspendedCounts = new Map(), republishedCounts = new Map();
  let suspendedTotal = 0, republishedTotal = 0;
  function increment(map,key) { map.set(key,(map.get(key)||0)+1); }
  const items = payload.games.map(row => {
    const pub = publishers.get(row.publisher_name);
    const display = pub?.display_name?.trim() || row.publisher_name || '';
    const comp = row.competitor_name || 'Ungrouped';
    const comps = row.competitor_names?.length ? row.competitor_names : row.competitor_name ? [row.competitor_name] : (pub?.list_ids || []).map(id=>lists.get(Number(id))).filter(Boolean);
    const game = isGame(row);
    categories[game ? 'games' : 'apps']++;
    increment(publisherCounts,row.publisher_name);
    if (suspended(row)) { suspendedTotal++; increment(suspendedCounts,comp); }
    if (republished(row)) { republishedTotal++; increment(republishedCounts,comp); }
    const id = platform === 'play' ? row.package_name : row.asin;
    const search = [row.title,id,row.publisher_name,display,...comps].map(v=>v||'').join(' ').toLowerCase();
    const statusSearch = [row.title,id,row.publisher_name,comp].map(v=>v||'').join(' ').toLowerCase();
    // A scoped snapshot is immutable. Normalize date keys once per revision,
    // not for every search or each comparator invocation during sorting.
    const dates = Object.create(null);
    return {row, game, display, comp, id, search, statusSearch, dates};
  });
  const counts = map => [...map].map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count || a.name.localeCompare(b.name));
  const index = { revision: boot + '-' + (++revisionCounter).toString(36), items, publishers, categories,
    publisherCounts: [...publisherCounts], suspendedTotal, republishedTotal,
    suspendedByComp: counts(suspendedCounts), republishedByComp: counts(republishedCounts) };
  indexCache.set(payload,{...indexCache.get(payload),[platform]:index});
  return index;
}
function visiblePublisherNames(payload, platform, list) {
  const group = list.startsWith('group_') ? payload.competitorGroups.find(g=>Number(g.id)===Number(list.slice(6))) : null;
  const groupPubs = new Set((group?.publisher_ids || []).map(Number)), groupLists = new Set((group?.list_ids || []).map(Number));
  return new Set(payload.publishers.filter(p=>{
    if (platform==='play' && p.is_suspended_account) return false;
    const ids = (p.list_ids || []).map(Number);
    if (list==='all') return true;
    if (group) return groupPubs.has(Number(p.id)) || ids.some(id=>groupLists.has(id));
    if (list==='ungrouped') return !ids.length;
    return ids.includes(Number(list));
  }).map(p=>p.publisher_name));
}
function indexedDate(entry, key) {
  if (key in entry.dates) return entry.dates[key];
  const row = entry.row;
  const value = key === 'discovered' ? row.first_seen_at :
    key === 'released' ? row.original_release_date || row.release_date :
    key === 'originalSort' ? row.original_release_date :
    key === 'updatedSort' ? row.last_updated_date : storeUpdateDate(row);
  return entry.dates[key] = dateMs(value);
}
function compareRows(platform, sort, a, b) {
  const x=a.row,y=b.row;
  const desc = key => num(y[key])-num(x[key]);
  if (sort==='rating') return desc('rating');
  if (sort==='reviews') return desc('review_count');
  if (sort==='release') return String(y.release_date||'').localeCompare(String(x.release_date||''));
  if (platform==='amazon') {
    if (sort==='price_desc') return desc('price');
    if (sort==='price_asc') return -desc('price');
    return desc('review_count');
  }
  if (sort==='delta') return desc('installs_delta_1d');
  if (sort==='first_seen') return String(y.first_seen_at||'').localeCompare(String(x.first_seen_at||''));
  if (sort==='original_release' || sort==='original_release_asc') {
    const m=indexedDate(a,"originalSort")||0,n=indexedDate(b,"originalSort")||0;
    return !m&&!n?0:!m?1:!n?-1:sort==='original_release_asc'?m-n:n-m;
  }
  if (sort==='last_updated') return (indexedDate(b,"updatedSort")||0)-(indexedDate(a,"updatedSort")||0);
  return num(y.real_installs??y.min_installs)-num(x.real_installs??x.min_installs);
}
function dateFilter(platform, query) {
  const field = query.dateBasis === 'first_seen_at' ? 'discovered' :
    query.dateBasis === 'release_date' ? 'released' :
    platform === 'amazon' && !query.dateBasis ? 'discovered' : 'updated';
  return {
    field,
    start: query.startMs !== undefined && query.startMs !== '' ? Number(query.startMs) : null,
    end: query.endMs !== undefined && query.endMs !== '' ? Number(query.endMs) : null,
    active: query.dateActive === '1',
    unknown: query.unknown === '1'
  };
}
function dateMatches(ms, filter) {
  const known = Number.isFinite(ms);
  return {known, inRange: !filter.active || (!known ? filter.unknown :
    (!Number.isFinite(filter.start) || ms >= filter.start) &&
    (!Number.isFinite(filter.end) || ms <= filter.end))};
}
function evaluateDate(row, platform, query) {
  const filter = dateFilter(platform, query);
  const raw = filter.field === 'discovered' ? row.first_seen_at :
    filter.field === 'released' ? row.original_release_date || row.release_date : storeUpdateDate(row);
  return dateMatches(dateMs(raw), filter);
}
function makeQuery(payload, platform, query = {}) {
  const index=getIndex(payload,platform);
  const list=asString(query.list,'all'), publisher=asString(query.publisher,'all');
  const appType=asString(query.appType,'all'), pricing=asString(query.pricing,'all'), status=asString(query.status,'all');
  const q=asString(query.q).trim().toLowerCase();
  const dates = dateFilter(platform, query);
  const visible=visiblePublisherNames(payload,platform,list);
  const stats={allTimeUnique:0,totalListings:0,matchingUnique:0,freeMatching:0,paidMatching:0,tbaMatching:0,freeShare:0,totalInstalls:0,totalDailyDelta:0,countryScannedCount:0,knownDateCount:0,unknownDateCount:0};
  const publisherStats=new Map();
  if (platform==='amazon') for (const p of payload.publishers) if (visible.has(p.publisher_name)) {
    publisherStats.set(p.publisher_name,{total:0,free:0,paid:0,unknownDate:0,allTimeMatching:0,allTimeTotal:num(p.total_games)});
  }
  const unique=new Set(), matched=[];
  const view=platform==='play' && ['suspended_games','republished_games','suspended_accounts'].includes(appType) ? appType : 'catalogue';
  const statusView=view==='suspended_games'||view==='republished_games';
  const statusQ=asString(query.statusQ).trim().toLowerCase(), statusComp=asString(query.statusComp,'all'), statusTime=asString(query.statusTime,'all');
  const days={today:1,'7d':7,'14d':14,'30d':30,'90d':90}[statusTime]||90;
  const suppliedSince=Number(query.statusSince);
  const statusCutoff=Number.isFinite(suppliedSince)&&suppliedSince>0?suppliedSince:Date.now()-days*86400000;
  for (const entry of index.items) {
    const {row,game,id}=entry;
    if (statusView) {
      if (view==='suspended_games'?!suspended(row):!republished(row)) continue;
      if (statusComp!=='all'&&entry.comp!==statusComp) continue;
      if (statusTime!=='all') {
        const ms=dateMs(view==='suspended_games'?(row.suspended_at||row.last_suspended_at):row.republished_at);
        if (!Number.isFinite(ms)||ms<statusCutoff) continue;
      }
      if (statusQ&&!entry.statusSearch.includes(statusQ)) continue;
      matched.push(entry); continue;
    }
    if (view==='suspended_accounts') continue;
    if ((appType==='game'&&!game)||(appType==='app'&&game)||!visible.has(row.publisher_name)) continue;
    const d=dateMatches(indexedDate(entry,dates.field),dates);
    const pStat=publisherStats.get(row.publisher_name);
    if (pStat) {
      pStat.allTimeMatching++; if(!d.known)pStat.unknownDate++;
      if(d.inRange){pStat.total++;if(row.pricing==='free')pStat.free++;else if(row.pricing==='paid')pStat.paid++;}
    }
    if (publisher!=='all'&&row.publisher_name!==publisher) continue;
    stats.totalListings++;
    if (!unique.has(id)) {
      unique.add(id);
      if(d.known)stats.knownDateCount++;else stats.unknownDateCount++;
      if(d.inRange) {
        stats.matchingUnique++;
        if(row.pricing==='free')stats.freeMatching++;else if(row.pricing==='paid')stats.paidMatching++;else if(row.pricing==='tba')stats.tbaMatching++;
        stats.totalInstalls+=num(row.real_installs??row.min_installs);
        stats.totalDailyDelta+=num(row.installs_delta_1d);
        if(row.country_scan)stats.countryScannedCount++;
      }
    }
    if (!d.inRange||(pricing!=='all'&&pricing!==row.pricing)||(q&&!entry.search.includes(q))) continue;
    if(platform==='play'&&status!=='all') {
      if(status==='reskins'){if(!row.reskin_confirmed&&!row.is_likely_reskin)continue;}
      else {const expected={prereg:'PRE_REGISTERED',live:'LIVE',early_access:'EARLY_ACCESS',suspended:'SUSPENDED'}[status];if(expected&&releaseStatus(row)!==expected)continue;}
    }
    matched.push(entry);
  }
  stats.allTimeUnique=unique.size;
  stats.freeShare=stats.matchingUnique?stats.freeMatching/stats.matchingUnique:0;
  if(statusView) {
    const field=view==='suspended_games'?'suspended_at':'republished_at';
    matched.sort((a,b)=>String(b.row[field]||'').localeCompare(String(a.row[field]||'')));
  } else matched.sort((a,b)=>compareRows(platform,query.sort,a,b));
  return {index,matched,stats,publisherStats:[...publisherStats],visible,view};
}
function batchCounts(payload, result, query, now = new Date()) {
  const list=asString(query.list,'all'), publisher=asString(query.publisher,'all'), days=Math.min(3650,Math.max(0,Math.trunc(Number(query.batchDays)||0)));
  const window=updateWindow(days,now);
  const all=new Set(), listSet=new Set(), pub=new Set();
  for(const {row,id} of result.index.items) {
    if(!isAndroidPackageName(id)||suspended(row))continue;
    if(!matchesUpdateWindow(row,window))continue;
    const pkg=String(id).trim();
    all.add(pkg);
    if(list!=='all'&&list!=='ungrouped'&&result.visible.has(row.publisher_name))listSet.add(pkg);
    if(publisher!=='all'&&row.publisher_name===publisher&&!result.index.publishers.get(row.publisher_name)?.is_suspended_account)pub.add(pkg);
  }
  return {all:all.size,list:listSet.size,publisher:pub.size};
}
function pageCatalogue(payload, platform, query={}, isAdmin=false) {
  const result=makeQuery(payload,platform,query), {index,matched}=result;
  const requestedOffset=Math.max(0,Math.trunc(Number(query.offset)||0));
  const offset=query.revision===index.revision?requestedOffset:0;
  const limit=query.limit==='0'?0:Math.max(1,Math.min(250,Math.trunc(Number(query.limit)||(platform==='play'?100:150))));
  const rows=matched.slice(offset,query.all==='1'?undefined:offset+limit).map(entry=>entry.row);
  const hasMetadata=query.revision!==index.revision;
  return {
    ...(hasMetadata?{summary:payload.summary,lists:payload.lists,publishers:payload.publishers,competitorGroups:payload.competitorGroups,snapshots:payload.snapshots}:{}),
    games:rows, pagination:{
      loadedAt:payload.catalogueLoadedAt,
      revision:index.revision,offset,total:matched.length,hasMore:offset+rows.length<matched.length,
      appCounts:index.categories,publisherCounts:index.publisherCounts,suspendedTotal:index.suspendedTotal,republishedTotal:index.republishedTotal,
      suspendedByComp:index.suspendedByComp,republishedByComp:index.republishedByComp,
      scopedStats:result.stats,publisherStats:result.publisherStats,
      ...(isAdmin&&platform==='play'&&query.batch==='1'?{batchCounts:batchCounts(payload,result,query)}:{})
    }
  };
}
// Spreadsheet formula injection protection applies to all string fields,
// including store titles and user-supplied publisher aliases.
function csvCell(value) {
  if(typeof value==='number'&&Number.isFinite(value))return String(value);
  let s=String(value??'');
  if(/^[\s\u0000-\u001f]*[=+\-@]/.test(s))s="'"+s;
  return '"'+s.replace(/"/g,'""')+'"';
}
function catalogueCsv(payload,platform,query) {
  const {matched}=makeQuery(payload,platform,query);
  const play=platform==='play';
  const headers=play?['Display Name','Play Store Publisher','Package Name','Title','Status','Pricing','Price (USD)','Real Installs','Daily Delta','Rating','Reviews','Countries Live','Play Launch Date','First Discovered (Atlas)','URL','Last Updated Date']:
    ['Display Name','Amazon Brand Name','ASIN','Title','Pricing','Price (USD)','Rating','Reviews','Amazon Release Date','First Discovered (Atlas)','URL'];
  const rows=matched.map(({row:g,display,id})=>[
    display,g.publisher_name,id,g.title,...(play?[releaseStatus(g)]:[]),g.pricing,g.price??0,
    ...(play?[g.real_installs??g.min_installs??0,g.installs_delta_1d??0]:[]),g.rating??'',g.review_count??0,
    ...(play?[g.country_scan?g.country_scan.liveCount:'']:[]),(play?(g.original_release_date||g.release_date):g.release_date)?String(play?(g.original_release_date||g.release_date):g.release_date).slice(0,10):'',g.first_seen_at?String(g.first_seen_at).slice(0,10):'',
    g.url||(play?'https://play.google.com/store/apps/details?id=':'https://www.amazon.com/dp/')+encodeURIComponent(id),...(play?[storeUpdateDate(g)||'']:[])
  ]);
  return [headers,...rows].map(row=>row.map(csvCell).join(',')).join('\r\n');
}
async function sendCataloguePage(req,res,payload,platform,snapshots,scopeKey,epoch,pool) {
  res.set('Cache-Control','private, no-store');
  if(req.query.format==='csv') {
    res.set('Content-Type','text/csv; charset=utf-8');
    res.set('Content-Disposition','attachment; filename="atlas-'+platform+'-games.csv"');
    return res.send(catalogueCsv(payload,platform,req.query));
  }
  const page=pageCatalogue(payload,platform,req.query,req.user?.role==='admin');
  if (pool && page.pagination.batchCounts) page.pagination.batchCounts.all = await countAllCountryCandidates(pool, req.query.batchDays);
  if (snapshots && epoch !== snapshots.epoch()) return expiredCatalogue(res);
  snapshots?.remember(scopeKey,page.pagination.revision,payload,epoch);
  return res.json(page);
}
module.exports={pageCatalogue,catalogueCsv,sendCataloguePage,makeQuery,evaluateDate,releaseStatus,batchCounts};
