import { useState } from "react";
import AtlasIcon from "./AtlasIcon";

const numberFormat = new Intl.NumberFormat();
const compactFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const numeric = value => value != null && value !== "" && Number.isFinite(Number(value));
const format = value => numeric(value) ? numberFormat.format(Number(value)) : "—";
const compact = value => numeric(value) ? compactFormat.format(Number(value)) : "—";

function InstallTrend({ points }) {
  const values = Array.isArray(points) ? points.filter(numeric).map(Number) : [];
  if (values.length < 2) return null;
  const min = Math.min(...values), max = Math.max(...values);
  const line = values.map((v, i) => `${2 + 116 * i / (values.length - 1)},${max === min ? 22 : 40 - 36 * (v - min) / (max - min)}`).join(" ");
  return <svg className="dossier-trend" viewBox="0 0 120 44" role="img"
    aria-label={`Recorded install trend: ${format(values[0])} to ${format(values.at(-1))}`}>
    <polygon points={`2,42 ${line} 118,42`} fill="currentColor" opacity=".13" />
    <polyline points={line} stroke="currentColor" strokeWidth="2.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

export function DossierStat({ label, value, detail, points, children }) {
  return <div className="dossier-stat">
    <div className="dossier-stat-label">{label}</div>
    <div className="dossier-stat-main">
      <strong title={String(value)}>{value}</strong>
      {points && <InstallTrend points={points} />}
    </div>
    {detail && <div className="dossier-stat-note">{detail}</div>}
    {children}
  </div>;
}

export function DossierFact({ label, children }) {
  return <div className="dossier-fact"><dt>{label}</dt><dd>{children}</dd></div>;
}

export function DossierIdentifier({ label, value, onCopy, copied }) {
  return <div className="dossier-identifier">
    <div className="min-w-0">
      <div className="dossier-label">{label}</div>
      <div className="dossier-id-text" title={value}>{value || "—"}</div>
    </div>
    {value && <button type="button" title={`Copy ${label}`} aria-label={`Copy ${value}`} onClick={onCopy} className="dossier-copy">
      <AtlasIcon name={copied ? "check" : "content_copy"} size={17} />
    </button>}
  </div>;
}

export function PlayDossierMetrics({ game, release, firstSeen, onCopy }) {
  const real = numeric(game.real_installs);
  const minimum = numeric(game.min_installs);
  const displayed = real ? format(game.real_installs) : game.installs || (minimum ? format(game.min_installs) : "—");
  const deltaAvailable = numeric(game.installs_delta_1d);
  const delta = Number(game.installs_delta_1d);
  const reviewCount = game.ratings_count || game.review_count || 0;
  return <section className="dossier-metrics" aria-label="Game intelligence">
    <DossierStat label={real ? "Real installs" : displayed !== "—" ? "Store-reported installs" : "Installs"}
      value={displayed} points={game.sparkline}
      detail={deltaAvailable ? <span className={delta > 0 ? "dossier-positive" : ""}>
        {delta > 0 && <AtlasIcon name="arrow_upward" size={13} />}
        {delta.toLocaleString(undefined, { signDisplay: "exceptZero" })} / day
      </span> : "Daily install change unavailable"} />
    <dl className="dossier-facts">
      <DossierFact label="Rating & reviews">
        <span className="dossier-rating"><AtlasIcon name="star" size={14} className="text-sem-warning" />{game.rating ? Number(game.rating).toFixed(2) : "—"}</span>
        <span className="dossier-fact-note">{format(reviewCount)} reviews</span>
      </DossierFact>
      <DossierFact label="Original release">{release}</DossierFact>
      <DossierFact label="First seen">{firstSeen}</DossierFact>
    </dl>
    <DossierIdentifier label="Package ID" value={game.package_name} onCopy={onCopy} />
  </section>;
}

export function DossierPortfolio({ title, entries, onSelect, store = "play", description, limit = 25 }) {
  const [expanded, setExpanded] = useState(false);
  const max = Math.min(limit, entries.length);
  const shown = expanded ? max : Math.min(4, max);
  if (!entries.length) return null;
  return <section className="dossier-portfolio">
    <h4>{title} <span>{format(entries.length)}</span></h4>
    {description && <p className="dossier-portfolio-description">{description}</p>}
    <div className="dossier-portfolio-list">
      {entries.slice(0, shown).map(item => {
        const installs = item.real_installs ?? item.min_installs;
        const metric = store === "play" ? compact(installs) : item.pricing === "paid" ? `$${Number(item.price || 0).toFixed(2)}` : "Free";
        return <button className="dossier-portfolio-row" key={store === "play" ? item.package_name : item.asin} type="button" onClick={() => onSelect?.(item)}>
          {item.icon ? <img loading="lazy" decoding="async" src={item.icon} alt="" /> : <span className="dossier-portfolio-placeholder"><AtlasIcon name="sports_esports" size={20} /></span>}
          <div className="dossier-portfolio-identity">
            <strong title={item.title}>{item.title || item.package_name || item.asin}</strong>
            <span>{store === "play" ? (item.release_date ? String(item.release_date).slice(0, 10) : "Release date unknown") : `${format(item.review_count || 0)} reviews`}</span>
          </div>
          <div className="dossier-portfolio-metric" title={store === "play" && numeric(installs) ? `${format(installs)} installs` : undefined}>
            <strong>{metric}</strong>{store === "play" && numeric(installs) && <span>installs</span>}
          </div>
          <AtlasIcon name="chevron_right" size={15} className="dossier-portfolio-arrow" />
        </button>;
      })}
    </div>
    {max > 4 && <button type="button" className="dossier-portfolio-more" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>
      {expanded ? "Show fewer titles" : `Show ${max - shown} more titles`}
      <AtlasIcon name={expanded ? "expand_less" : "expand_more"} size={16} />
    </button>}
    {expanded && entries.length > max && <p className="dossier-portfolio-description">Showing {max} of {format(entries.length)} titles.</p>}
  </section>;
}
