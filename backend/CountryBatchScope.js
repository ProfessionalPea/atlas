const { updateWindow } = require('./GameUpdateDate');
const { isAndroidPackageName } = require('./AndroidPackage');
const validId = value => (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value)) &&
  Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 2147483647;

// Explicit scopes scan their active publisher membership; global scope also
// retains games discovered outside the canonical publisher catalogue.
const scopes = {
  publisher: { field:'publisherId', table:'play_publishers', label:'publisher_name', name:'Publisher', predicate:'p.id = $1 AND NOT COALESCE(p.is_suspended_account,false)' },
  list: { field:'listId', table:'play_lists', label:'name', name:'List', predicate:`NOT COALESCE(p.is_suspended_account,false) AND EXISTS (
    SELECT 1 FROM play_list_publishers m WHERE m.publisher_id=p.id AND m.list_id=$1)` },
  group: { field:'groupId', table:'competitor_groups', label:'name', name:'Competitor batch', predicate:`NOT COALESCE(p.is_suspended_account,false) AND EXISTS (
    SELECT 1 FROM play_list_publishers m JOIN play_lists l ON l.id=m.list_id
    JOIN competitor_group_members gm ON gm.competitor_id=l.competitor_id
    WHERE m.publisher_id=p.id AND gm.group_id=$1)` }
};
async function countryBatchCandidates(pool, scope, body) {
  const config = Object.hasOwn(scopes,scope) ? scopes[scope] : null;
  if (scope !== 'all' && !config) return { status:400, error:'Invalid country scan scope.' };
  let label='All Games in Atlas', params=[];
  if (config) {
    if (!validId(body[config.field])) return {status:400,error:'Invalid or missing scan scope ID.'};
    params=[Number(body[config.field])];
    const found=await pool.query(`SELECT ${config.label} AS name FROM ${config.table} WHERE id=$1`,params);
    if (!found.rows.length) return {status:404,error:'The selected scan scope no longer exists.'};
    label=config.name+': '+found.rows[0].name;
  }
  const result=await pool.query(`SELECT DISTINCT g.package_name,g.title,g.last_updated_date::text AS last_updated_date,
      COALESCE(g.real_installs,g.min_installs,0) AS sort_installs
    FROM ${config ? "account_games ag JOIN play_publishers p ON p.id=ag.account_id JOIN games g ON g.id=ag.game_id" : "games g"}
    WHERE NOT COALESCE(g.is_suspended,false) AND COALESCE(g.release_status,'LIVE') <> 'SUSPENDED'
      ${config ? 'AND '+config.predicate : ''}
    ORDER BY sort_installs DESC, g.package_name ASC`,params);
  return { rows:result.rows, label };
}
function cleanCountryCandidates(rows) {
  const packages=new Map();
  for(const row of rows) {
    if(!isAndroidPackageName(row.package_name))continue;
    const key=String(row.package_name).trim();
    if(!packages.has(key))packages.set(key,{...row,package_name:key});
  }
  return [...packages.values()];
}
// Count the full global scope without downloading unlinked titles to the UI.
async function countAllCountryCandidates(pool, days) {
  const window=updateWindow(Math.min(3650,Math.max(0,Math.trunc(Number(days)||0))));
  const {rows}=await pool.query(`SELECT COUNT(DISTINCT btrim(package_name))::int AS count FROM games
    WHERE NOT COALESCE(is_suspended,false) AND COALESCE(release_status,'LIVE') <> 'SUSPENDED'
      AND btrim(package_name) ~ '^[A-Za-z0-9_]+([.][A-Za-z0-9_]+)+$'
      ${window?'AND last_updated_date BETWEEN $1::date AND $2::date':''}`,window?[window.start,window.end]:[]);
  return Number(rows[0]?.count)||0;
}
module.exports={countryBatchCandidates,cleanCountryCandidates,countAllCountryCandidates};
