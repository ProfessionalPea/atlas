// One canonical policy for authenticated API access. Unknown reader routes are
// denied, including future routes; Express' case/strict routing defaults cannot
// bypass authorization. Admins retain existing workflows.
const TABS = new Set(['playStore', 'amazon', 'summary', 'collections', 'automated', 'dashboard', 'countryScans', 'settings']);
const readerRoutes = [
  ['playStore', /^\/play\/(?:overview|publisher-search|lookup)$/],
  ['playStore', /^\/play\/games\/[^/]+\/(?:artwork|changes|card-history)$/],
  ['playStore', /^\/(?:country-scans\/latest|game-keywords|games\/[^/]+\/keywords|telemetry\/[^/]+)$/],
  ['amazon', /^\/amazon\/(?:overview|publisher-search)$/],
  ['summary', /^\/summary\/market-pulse$/],
  ['collections', /^\/collections(?:\/[^/]+)?$/],
  ['automated', /^\/lists$/],
  // Used by global search and the shared catalog navigation. Their handlers
  // apply competitor scope, even for accounts with no explicit tab restrictions.
  [null, /^\/(?:stats|competitors|saved-competitors|suspended-games|trending|competitor-history|competitor-groups|workspace-search)$/]
];
function canonicalPath(path) {
  return String(path || '').toLowerCase().replace(/\/+$/, '') || '/';
}
function validIds(values) {
  return Array.isArray(values) && values.every(v => (typeof v === 'number' || typeof v === 'string' && /^\d+$/.test(v)) && Number.isSafeInteger(Number(v)) && Number(v) > 0 && Number(v) <= 2147483647);
}
function validStoredPermissions(row) {
  return (row.allowed_tabs == null || Array.isArray(row.allowed_tabs) && row.allowed_tabs.every(t => TABS.has(t))) &&
    (row.allowed_competitor_ids == null || validIds(row.allowed_competitor_ids));
}
function allowedIds(user) {
  if (user?.role === 'admin') return null;
  const ids = user?.permissions?.allowedCompetitorIds;
  if (ids == null || Array.isArray(ids) && ids.length === 0) return null;
  // Invalid scopes never mean global access.
  return validIds(ids) ? [...new Set(ids.map(Number))] : [];
}
function hasTab(user, tab) {
  const tabs = user?.permissions?.allowedTabs;
  return user?.role === 'admin' || tab == null || tabs == null || Array.isArray(tabs) && (!tabs.length || tabs.includes(tab));
}
function canAccess(user, method, path) {
  if (!user || !['admin', 'view-only'].includes(user.role)) return false;
  if (user.role === 'admin') return true;
  const p = canonicalPath(path);
  if (method === 'POST' && p === '/play/lookup/save') return hasTab(user, 'playStore') && user.permissions?.canLookupSave !== false;
  if (method !== 'GET' && method !== 'HEAD') return false;
  return readerRoutes.some(([tab, re]) => re.test(p) && hasTab(user, tab));
}
// A database/network exception is not proof that a credential was revoked.
async function requireValidatedSession(resolveUser, req, res) {
  let user;
  try { user = await resolveUser(req); }
  catch (error) {
    // Fail closed, without disclosing database details or forcing a new login.
    res.set('Cache-Control', 'private, no-store');
    res.set('Retry-After', '5');
    res.status(503).json({ code: 'ATLAS_SESSION_UNAVAILABLE', error: 'Session verification is temporarily unavailable. Please retry.' });
    return null;
  }
  if (!user) {
    res.status(401).json({ code: 'ATLAS_SESSION_INVALID', error: 'Session invalid or expired. Please sign in.' });
    return null;
  }
  return user;
}
function requireApiAccess(resolveUser) {
  return async (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    const user = await requireValidatedSession(resolveUser, req, res);
    if (!user) return;
    if (!canAccess(user, req.method, req.path)) return res.status(403).json({error:'Forbidden: You do not have permission to access this resource.'});
    req.user = user;
    res.set('Cache-Control','private, no-store');
    return next();
  };
}
// Filter raw catalog rows before deriving counts, group membership, names or
// shared publisher labels. List IDs are NOT competitor IDs.
function scopeCatalogRows(allowed, lists, memberships, publishers, games) {
  if (!allowed) return {lists,memberships,publishers,games};
  lists = lists.filter(l => allowed.has(Number(l.competitor_id)));
  const listIds = new Set(lists.map(l => Number(l.id)));
  memberships = memberships.filter(m => listIds.has(Number(m.list_id)));
  const pubIds = new Set(memberships.map(m => Number(m.publisher_id)));
  return {lists,memberships,publishers:publishers.filter(p => pubIds.has(Number(p.id))),games:games.filter(g => pubIds.has(Number(g.publisher_id)))};
}
function scopeGroup(row, allowed) {
  if (!allowed) return row;
  const membership = (row.competitor_ids || []).map((id,index)=>({id:Number(id),name:row.competitor_names?.[index]})).filter(x=>allowed.has(x.id));
  return {...row, competitor_ids:membership.map(x=>x.id),competitor_names:membership.map(x=>x.name)};
}
async function canReadGame(pool,user,{packageName=null,gameId=null}={}) {
  const ids = allowedIds(user);
  if (ids === null) return true;
  if (!ids.length) return false;
  const {rows} = await pool.query(
    `SELECT 1 FROM games g JOIN account_games ag ON ag.game_id=g.id
       LEFT JOIN accounts a ON a.id=ag.account_id
       LEFT JOIN play_list_publishers m ON m.publisher_id=ag.account_id
       LEFT JOIN play_lists l ON l.id=m.list_id
       WHERE (($1::int IS NOT NULL AND g.id=$1) OR ($2::text IS NOT NULL AND LOWER(g.package_name)=LOWER($2)))
         AND (a.competitor_id=ANY($3::int[]) OR l.competitor_id=ANY($3::int[])) LIMIT 1`, [gameId,packageName,ids]);
  return rows.length > 0;
}
async function canSaveLookup(pool,user,listId) {
  const ids = allowedIds(user);
  if (ids !== null && (!ids.length || listId == null)) return false;
  if (listId == null) return true;
  if (!Number.isSafeInteger(listId) || listId <= 0 || listId > 2147483647) return false;
  const {rows} = await pool.query('SELECT 1 FROM play_lists WHERE id=$1 AND ($2::int[] IS NULL OR competitor_id=ANY($2::int[]))',[listId,ids]);
  return rows.length > 0;
}
module.exports={TABS,canonicalPath,validIds,validStoredPermissions,allowedIds,hasTab,canAccess,requireApiAccess,requireValidatedSession,scopeCatalogRows,scopeGroup,canReadGame,canSaveLookup};
