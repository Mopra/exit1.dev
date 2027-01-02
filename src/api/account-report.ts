// Wire types of the getAccountReport callable.
// Mirrors functions/src/account-report-types.ts. Change one, change the other.

export interface AccountReportRequest {
  accountId?: string;              // added by src/lib/callable.ts
  timeZone: string;                // IANA; invalid becomes "UTC"
  history: "short" | "long";       // 62 or 181 local days
  endDay?: string;                 // 'YYYY-MM-DD' local. Only for custom ranges outside the loaded days
}
export type SpanState = "d" | "m" | "b" | "n"; // down, maintenance, blocked, no data
/** [state, start, end): ms after historyStartMs. Time in no span was up. */
export type ReportSpan = [SpanState, number, number];

export interface AccountReport {
  v: 1;
  timeZone: string;
  historyStartMs: number;          // start of days[0]
  dataThroughMs: number;           // end of what is counted, UTC ms
  days: string[];                  // local days, oldest first; the last may be partial
  dayStartsMs: number[];           // days.length + 1 entries; the last is the END of the last day
  planDays: number;                // OWNER's retention in days
  limitedByPlan: boolean;
  checks: Record<string, ReportCheckData>; // a check without rows is absent: no data
  factsThroughMs?: number;         // R2. Absent: no R2 data, show R1
}
export interface ReportCheckData {
  spans: ReportSpan[];             // sorted, stitched across midnight, never overlapping
  truncatedBefore?: number;        // ms offset; everything before it is one "n" span
  // R2, all optional
  outages?: OutageFacts[];
  held?: number[];                 // ms offsets of alarms held back
  speed?: {
    firstUtcDay: string;
    typicalMs: (number | null)[];  // one per UTC day; null = fewer than 12 answers
    slowMs: (number | null)[];     // p90
    firstByte: { d7: number | null; d30: number | null; d90: number | null }; // 0 to 1, median
  };
}
export interface OutageFacts {
  start: number;                   // ms offset, equals the "d" span's start
  firstFailure: number | null;     // earlier unconfirmed failure
  cause: CauseCode;
  statusCode: number | null;       // null when not an HTTP answer
  region: string | null;
  peer: { region: string; agreed: boolean; at: number | null } | null; // null = not asked
  alertSent: boolean | null;       // null = unknown, show nothing
  ips: string[];                   // at most 8
  org: string | null;
  cdn: string | null;
}
export type CauseCode = "timeout" | "server_error" | "gateway" | "origin_unreachable" | "refused"
  | "reset" | "dns" | "cert_expired" | "cert_invalid" | "not_found" | "denied" | "rate_limited"
  | "content" | "unexpected_status" | "ping" | "heartbeat" | "unreachable" | "too_slow"
  | "target_resolves_private" // the name pointed to an address that is not public: an outage like any other
  | "target_not_allowed" | "our_error" // on our side, so they say nothing about the monitor
  | "other";

export interface AccountReportResponse {
  success: true;
  data: AccountReport;
}
