// Small, store-scoped search endpoint. No overview payload, no catalogue scan.
// SQL identifiers come exclusively from these static statements.
function createPublisherSearch(pool, store) {
  if (!['play', 'amazon'].includes(store)) throw new Error('Invalid store');
  const membership = store === 'play'
    ? '(l.id = ANY($2::int[]) OR l.competitor_id = ANY($2::int[]))'
    : 'l.competitor_id = ANY($2::int[])';
  const active = store === 'play' ? 'AND NOT COALESCE(p.is_suspended_account, false)' : '';
  const sql = `
    SELECT p.id, p.publisher_name, p.display_name
    FROM ${store}_publishers p
    WHERE (strpos(lower(p.publisher_name), $1) > 0
      OR strpos(lower(COALESCE(p.display_name, '')), $1) > 0
      OR strpos(lower(COALESCE(p.source_url, '')), $1) > 0
      OR p.id::text = $1)
      ${active}
      AND ($2::int[] IS NULL OR EXISTS (
        SELECT 1 FROM ${store}_list_publishers m
        JOIN ${store}_lists l ON l.id = m.list_id
        WHERE m.publisher_id = p.id AND ${membership}
      ))
    ORDER BY CASE WHEN lower(p.publisher_name) = $1 OR lower(COALESCE(p.display_name, '')) = $1 THEN 0
      WHEN strpos(lower(COALESCE(p.display_name, p.publisher_name)), $1) = 1 THEN 1 ELSE 2 END,
      lower(COALESCE(p.display_name, p.publisher_name)), p.id
    LIMIT 5`;
  return async (req, res) => {
    const term = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    res.set('Cache-Control', 'private, no-store');
    if (term.length < 2 || term.length > 160) return res.json([]);
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    const allowed = req.user.permissions?.allowedCompetitorIds;
    const ids = req.user.role !== 'admin' && Array.isArray(allowed) && allowed.length
      ? allowed.map(Number).filter(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647) : null;
    try {
      const { rows } = await pool.query(sql, [term, ids]);
      return res.json(rows);
    } catch (error) {
      console.error('Publisher search failed:', error.message);
      return res.status(500).json({ error: 'Unable to search accounts' });
    }
  };
}
module.exports = { createPublisherSearch };
