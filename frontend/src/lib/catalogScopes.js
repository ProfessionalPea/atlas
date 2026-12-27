// The overview can include shared competitor folders; only expose memberships
// actually backed by a publisher returned for this store and permission scope.
export function scopedCompetitorOptions(overview) {
  const publishers = overview.publishers || [];
  const result = [{ value: "all", label: `All Competitors (${publishers.length} accounts)`, icon: "public" }];
  const count = (listIds, publisherIds = []) => {
    const ids = new Set(listIds.map(Number));
    const pubs = new Set(publisherIds.map(Number));
    return publishers.filter(p => pubs.has(Number(p.id)) || (p.list_ids || []).some(id => ids.has(Number(id)))).length;
  };
  for (const group of overview.competitorGroups || []) {
    const accounts = count(group.list_ids || [], group.publisher_ids || []);
    if (accounts) result.push({ value: `group_${group.id}`, label: group.name,
      group: "Competitor batches", badge: `${accounts} accounts`, icon: "folder_special" });
  }
  for (const list of overview.lists || []) {
    const accounts = count([list.id]);
    if (accounts) result.push({ value: list.id, label: list.name, group: "Competitors",
      badge: `${accounts} accounts`, icon: "folder" });
  }
  const ungrouped = publishers.filter(p => !(p.list_ids || []).length).length;
  if (ungrouped) result.push({ value: "ungrouped", label: `Ungrouped Accounts (${ungrouped})`, icon: "folder_open" });
  return result;
}
