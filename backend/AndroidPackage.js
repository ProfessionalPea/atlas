// Match the country scanner's accepted Android package identifiers.
function isAndroidPackageName(value) {
  return /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(String(value || '').trim());
}
module.exports = { isAndroidPackageName };
