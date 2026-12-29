const { createVersionedReadCache, catalogueScopeKey } = require('./VersionedReadCache');
const searchCache = createVersionedReadCache({ ttlMs: 15_000, maxEntries: 128 });
const invalidateWorkspaceSearch = () => searchCache.invalidate();
const { resolveEffectivePricing } = require('./PriceClassification');
const { allowedIds, hasTab } = require('./AccessPolicy');

// Each query is bounded, uses literal substring search (not wildcard patterns),
// and filters permissions before ranking. The legacy directory is never loaded.
const match = expr => `strpos(lower(COALESCE(${expr},'')), $1)>0`;
const scope = store => `($2::int[] IS NULL OR EXISTS (
  SELECT 1 FROM ${store}_list_publishers m JOIN ${store}_lists l ON l.id=m.list_id
  WHERE m.publisher_id=p.id AND l.competitor_id=ANY($2::int[])))`;
const names = store => `COALESCE((SELECT string_agg(l.name,' ') FROM ${store}_list_publishers m
    JOIN ${store}_lists l ON l.id=m.list_id WHERE m.publisher_id=p.id
    AND ($2::int[] IS NULL OR l.competitor_id=ANY($2::int[]))),'')`;
const scoped = store => `${store}_scoped AS (
  SELECT p.id,p.publisher_name,p.display_name,p.source_url,
    ${store==='play'?'p.is_suspended_account,':''} ${names(store)} AS competitor_names
  FROM ${store}_publishers p WHERE ${scope(store)}
)`;
const publisher = store => `SELECT p.id,p.publisher_name,p.display_name,'${store}' AS store
  FROM ${store}_scoped p WHERE TRUE
  ${store==='play'?'AND NOT COALESCE(p.is_suspended_account,false)':''}
  AND (${match('p.publisher_name')} OR ${match('p.display_name')} OR ${match('p.source_url')} OR p.id::text=$1 OR ${match('p.competitor_names')})
  ORDER BY CASE WHEN lower(p.publisher_name)=$1 OR lower(p.display_name)=$1 THEN 0 ELSE 1 END,
    lower(COALESCE(p.display_name,p.publisher_name)),p.id LIMIT 5`;
const gameFields = `g.id,g.package_name,g.title,g.category,g.rating,g.ratings_count AS review_count,g.icon,
  g.real_installs,g.min_installs,g.installs_delta_1d,g.release_date::text,g.original_release_date::text,
  g.last_updated_date::text,g.first_seen_at,g.is_paid,g.price,g.is_suspended,g.release_status,g.ad_count,
  g.campaign_active,g.price_status,g.manual_price_status`;
const playGames = `SELECT DISTINCT ON (hits.package_name) hits.* FROM (
  SELECT ${gameFields},p.publisher_name,p.id AS publisher_id,1 AS source_rank
  FROM account_games ag JOIN games g ON g.id=ag.game_id JOIN play_scoped p ON p.id=ag.account_id
  WHERE (${match('g.title')} OR ${match('g.package_name')} OR ${match('p.publisher_name')}
    OR ${match('p.display_name')} OR ${match('p.competitor_names')})
  UNION ALL
  SELECT ${gameFields},a.publisher_name,a.id AS publisher_id,2 AS source_rank
  FROM games g LEFT JOIN account_games ag ON ag.game_id=g.id LEFT JOIN accounts a ON a.id=ag.account_id
  LEFT JOIN competitors c ON c.id=a.competitor_id
  WHERE ($2::int[] IS NULL OR c.id=ANY($2::int[])) AND (${match('g.title')} OR ${match('g.package_name')}
    OR ${match('a.publisher_name')} OR ${match('c.name')})
  ) hits ORDER BY hits.package_name,hits.source_rank,hits.publisher_id`;
const playRanked = `SELECT * FROM (${playGames}) games ORDER BY
  CASE WHEN lower(package_name)=$1 OR lower(title)=$1 THEN 0 WHEN strpos(lower(title),$1)=1 THEN 1 ELSE 2 END,
  COALESCE(real_installs,min_installs,0) DESC,package_name LIMIT 5`;
const amazonRanked = `SELECT g.asin,g.title,g.icon,g.publisher_name,g.publisher_id,g.pricing,g.price,g.rating,g.review_count,g.url
  FROM amazon_games g JOIN amazon_scoped p ON p.id=g.publisher_id
  WHERE (${match('g.title')} OR ${match('g.asin')} OR ${match('p.publisher_name')}
    OR ${match('p.display_name')} OR ${match('p.competitor_names')})
  ORDER BY CASE WHEN lower(g.asin)=$1 OR lower(g.title)=$1 THEN 0 WHEN strpos(lower(g.title),$1)=1 THEN 1 ELSE 2 END,
    g.review_count DESC NULLS LAST,g.asin,g.publisher_id LIMIT 5`;
const competitors = `SELECT c.id,c.name,c.ads_id FROM competitors c WHERE ($2::int[] IS NULL OR c.id=ANY($2::int[]))
  AND (${match('c.name')} OR ${match('c.ads_id::text')}) ORDER BY lower(c.name),c.id LIMIT 4`;
const legacyPublishers = `SELECT a.id,a.publisher_name,c.name AS "competitorName",c.id AS "competitorId"
  FROM accounts a JOIN competitors c ON c.id=a.competitor_id WHERE ($2::int[] IS NULL OR c.id=ANY($2::int[]))
  AND (${match('a.publisher_name')} OR ${match('c.name')}) ORDER BY lower(a.publisher_name),a.id LIMIT 4`;
const aggregate = (sql, alias) => `COALESCE((SELECT json_agg(t) FROM (${sql}) t),'[]'::json) AS ${alias}`;
const EMPTY = { games:[], publishers:[], competitors:[] };
function createWorkspaceSearch(pool) {
  return async (req,res) => {
    res.set('Cache-Control','private, no-store');
    if (!req.user) return res.status(401).json({error:'Unauthorized'});
    const term=typeof req.query.q==='string'?req.query.q.trim().toLowerCase():'';
    const play=hasTab(req.user,'playStore'),amazon=hasTab(req.user,'amazon'),ids=allowedIds(req.user);
    if(term.length<2||term.length>160||(!play&&!amazon)||ids?.length===0)return res.json(EMPTY);
    try {
      const cols = [
        ...(play?[aggregate(playRanked,'play_games'),aggregate(publisher('play'),'play_publishers'),aggregate(competitors,'competitors'),aggregate(legacyPublishers,'legacy_publishers')]:[]),
        ...(amazon?[aggregate(amazonRanked,'amazon_games'),aggregate(publisher('amazon'),'amazon_publishers')]:[])
      ];
      // Single DB round trip instead of the large directory and separate publisher requests.
      const key=JSON.stringify([catalogueScopeKey(ids),play,amazon,term]);
      const r=await searchCache.read(key, async () => {
        const ctes=[...(play?[scoped('play')]:[]),...(amazon?[scoped('amazon')]:[])];
        const {rows}=await pool.query('WITH '+ctes.join(', ')+' SELECT '+cols.join(', '),[term,ids]);
        return rows[0]||{};
      });
      const pp=r.play_publishers||[];
      const games=(r.play_games||[]).map(g=>({...g,pricing:resolveEffectivePricing(g).pricing}));
      return res.json({games:[...games,...(r.amazon_games||[])],
        publishers:[...pp,...(r.amazon_publishers||[]),...(r.legacy_publishers||[]).filter(p=>!pp.some(x=>x.publisher_name===p.publisher_name))],
        competitors:r.competitors||[]});
    } catch(err) {
      console.error('[Workspace search]',err.message);
      return res.status(500).json({error:'Unable to search Atlas.'});
    }
  };
}
module.exports={createWorkspaceSearch,invalidateWorkspaceSearch};
