// Newest detected suspension first; entries with no known date come last.
export function sortSuspendedAccounts(publishers) {
  const time = value => {
    const ms = value ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : -Infinity;
  };
  return publishers.filter(p => Boolean(p.is_suspended_account)).sort((a, b) =>
    (time(b.account_suspended_at) - time(a.account_suspended_at)) ||
    String(a.display_name || a.publisher_name || "").localeCompare(String(b.display_name || b.publisher_name || "")) ||
    Number(a.id || 0) - Number(b.id || 0));
}
