// The Node.js runtime this node runs on, against the newest security releases (audit NA-06). The node still starts
// on an older runtime (a refusal would stop public nodes until their operator updates), but it says so at start and
// in /health, so operators see it.

// lowest patched release per supported major line: the Node.js security releases of 9 December 2026
export const PATCHED = { 22: [22, 24, 0], 24: [24, 24, 0], 26: [26, 15, 0] };

export function runtimeStatus(version = process.version) {
  const v = version.replace(/^v/, '').split('.').map(Number);
  const min = PATCHED[v[0]];
  const below = (a, b) => a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
  const outdated = !min || below(v, min);
  return { node: 'v' + v.join('.'), outdated, ...(outdated ? { update: min ? `to ${min.join('.')} or later` : 'to a supported line: ' + Object.values(PATCHED).map((x) => x.join('.')).join(', ') } : {}) };
}
