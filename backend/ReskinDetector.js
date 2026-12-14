/**
 * ReskinDetector.js
 * Lightweight, deterministic detector for rebranded/reskinned Android packages
 * (e.g. `com.el.howto.catchfish.game` currently titled "Gilla: Multiplayer Horror Game").
 */

const GENERIC_PACKAGE_TOKENS = new Set([
  'com', 'org', 'net', 'io', 'co', 'app', 'apps', 'game', 'games', 'studio', 'studios',
  'play', 'mobile', 'free', '3d', '2d', 'sim', 'simulator', 'online', 'offline',
  'multiplayer', 'pro', 'lite', 'hd', 'fun', 'new', 'best', 'real', 'inc', 'ltd',
  'llc', 'dev', 'tech', 'interactive', 'entertainment', 'android', 'google', 'world',
  'city', 'life', 'adventure', 'action', 'casual', 'puzzle', 'idle', 'tycoon',
  'hero', 'king', 'master', 'super', 'mini', 'mega', 'ultra', 'my', 'the', 'and',
  'for', 'with', 'in', 'of', 'to', 'a', 'an', 'v2', '2024', '2025', '2026'
]);

function detectPackageTitleMismatch(packageName, title) {
  const pkg = String(packageName || '').trim().toLowerCase();
  const rawTitle = String(title || '').trim();
  if (!pkg || !rawTitle || pkg === rawTitle.toLowerCase()) {
    return { isLikelyReskin: false, packageTokens: [], reason: null };
  }

  const segments = pkg.split(/[._-]+/).filter(Boolean);
  // Drop TLD (`com`, `org`, etc.) and short 1-2 char studio/publisher prefixes (`el`, `um`, `al`, `uz`)
  const meaningfulSegments = segments.slice(1).filter((seg, idx) => {
    if (idx === 0 && seg.length <= 3) return false;
    if (seg.length <= 2) return false;
    return !GENERIC_PACKAGE_TOKENS.has(seg);
  });

  if (meaningfulSegments.length === 0) {
    return { isLikelyReskin: false, packageTokens: [], reason: null };
  }

  // Only flag when there's a strong descriptive signal in the package ID:
  // either >= 2 descriptive segments, or 1 long (>= 7 chars) descriptive segment
  const hasStrongSignal =
    meaningfulSegments.length >= 2 || meaningfulSegments.some((s) => s.length >= 7);
  if (!hasStrongSignal) {
    return { isLikelyReskin: false, packageTokens: [], reason: null };
  }

  const titleCompact = rawTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!titleCompact || titleCompact.length < 3) {
    return { isLikelyReskin: false, packageTokens: [], reason: null };
  }

  const titleTokens = rawTitle
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3);

  for (const seg of meaningfulSegments) {
    if (titleCompact.includes(seg)) {
      return { isLikelyReskin: false, packageTokens: [], reason: null };
    }
    const stem = seg.length >= 5 ? seg.slice(0, 4) : seg;
    if (stem.length >= 4 && titleTokens.some((t) => t.startsWith(stem) || t.includes(stem))) {
      return { isLikelyReskin: false, packageTokens: [], reason: null };
    }
  }

  const previewTokens = meaningfulSegments.slice(0, 3);
  return {
    isLikelyReskin: true,
    packageTokens: previewTokens,
    reason: `Package ID tokens (${previewTokens.join(', ')}) do not match current title`
  };
}

module.exports = {
  detectPackageTitleMismatch
};
