/**
 * One eligibility rule for peer collaboration, shared by the directory, the
 * canvas, dispatch, creation and reports.
 *
 * The host's `origin` is the product classification. A `rewind` child takes its
 * archived source's place and a `side` conversation forks another Session; this
 * release keeps both visible but not dispatchable, so neither inherits the
 * source's receipts, obligations or authorizations. `parentSession` alone does
 * not classify a Session: historical ordinary forks may carry it.
 */
const REASONS = Object.freeze({
  subagent: 'SUBAGENT_SESSION',
  side: 'SIDE_SESSION',
  rewind: 'REWIND_SESSION',
  unknown: 'UNKNOWN_ORIGIN'
});

const HOST_ORIGINS = new Set(['subagent', 'side', 'rewind']);

/**
 * @param {{ origin?: string } | undefined} header Session header
 * @returns {{ kind: 'ordinary'|'subagent'|'side'|'rewind'|'unknown', dispatchable: boolean, reason?: string }}
 */
export function classifySession(header) {
  const origin = header?.origin;
  const kind = origin ? (HOST_ORIGINS.has(origin) ? origin : 'unknown') : 'ordinary';
  return kind === 'ordinary' ? { kind, dispatchable: true } : { kind, dispatchable: false, reason: REASONS[kind] };
}
