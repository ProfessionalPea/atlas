// A store's latest update date is not its original launch, discovery, or scan date.
// Work in UTC calendar days (today counts as day one).
function storeUpdateDate(row) {
  const raw = row?.last_updated_date;
  if (!raw) return null;
  const key = raw instanceof Date
    ? (Number.isFinite(raw.getTime()) ? raw.toISOString().slice(0, 10) : null)
    : String(raw).trim().slice(0, 10);
  if (!key || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const ms = Date.parse(key + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === key ? key : null;
}

function storeUpdateDateFromEpoch(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 1000000000000) return null;
  return storeUpdateDate({ last_updated_date: new Date(ms) });
}

function updateWindow(days, now = new Date()) {
  const count = Math.min(365000, Math.floor(Number(days)));
  if (!Number.isFinite(count) || count <= 0) return null;
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  return {
    start: new Date(today.getTime() - (count - 1) * 86400000).toISOString().slice(0, 10),
    end: today.toISOString().slice(0, 10)
  };
}

function matchesUpdateWindow(row, window) {
  if (!window) return true;
  const key = storeUpdateDate(row);
  return Boolean(key && key >= window.start && key <= window.end);
}

module.exports = { storeUpdateDate, storeUpdateDateFromEpoch, updateWindow, matchesUpdateWindow };
