// The compact Market Trends API already supplies the publisher account using
// the same display-name preference as the Play Store catalogue.
export function trendGameMetadata(game) {
  const publisher = String(game.publisher_name || "").trim() || "Unknown publisher";
  const context = [game.competitor_name, game.primaryGenre, game.last_updated_date?.slice(0, 10)]
    .filter(Boolean)
    .join(" · ");
  const tooltip = [game.title || game.package_name, `Publisher: ${publisher}`, context]
    .filter(Boolean)
    .join(" · ");
  return { publisher, context, tooltip };
}
