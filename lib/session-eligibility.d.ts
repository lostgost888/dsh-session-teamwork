export type SessionKind = 'ordinary' | 'subagent' | 'side' | 'rewind' | 'unknown';

export interface SessionEligibility {
  kind: SessionKind;
  /** Only ordinary top-level sessions take part in peer collaboration. */
  dispatchable: boolean;
  /** Stable reason code when not dispatchable, e.g. REWIND_SESSION. */
  reason?: string;
}

export declare function classifySession(header?: { origin?: string }): SessionEligibility;
