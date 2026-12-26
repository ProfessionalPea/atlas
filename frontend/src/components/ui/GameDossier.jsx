import AtlasIcon from "./AtlasIcon";

const numberFormat = new Intl.NumberFormat();
const numeric = value => value != null && value !== "" && Number.isFinite(Number(value));
const format = value => numeric(value) ? numberFormat.format(Number(value)) : "—";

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
      <AtlasIcon name={copied ? "check" : "content_copy"} size={15} /><span>{copied ? "Copied" : "Copy"}</span>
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
