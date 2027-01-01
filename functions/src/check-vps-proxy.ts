// Runs a manual check through the VPS runner. Split out of checks.ts.
import * as logger from "firebase-functions/logger";
import { CONFIG } from "./config";
import { Website } from "./types";
import { VPS_MANUAL_CHECK_SECRET } from "./env";
import { checkRestEndpoint, checkTcpEndpoint, checkUdpEndpoint, checkPingEndpoint, checkWebSocketEndpoint } from "./check-utils";
import { type CheckType } from "./check-helpers";
import { heartbeatNoVerdict } from "./heartbeat-policy";

// ── VPS proxy for manual checks ──
// Routes check execution through the VPS that runs the check's schedule, so the
// request comes from a static IP that users can allowlist. Falls back to local execution if the VPS is
// unreachable or not configured.
export async function executeCheckViaVps(website: Website, checkType: CheckType) {
  // The region that owns the check: it answers from the address the customer
  // allowed, holds a heartbeat's pings, and can check again at once.
  const vpsUrl = CONFIG.VPS_REGION_URLS[website.checkRegion ?? ""] ?? CONFIG.VPS_MANUAL_CHECK_URL;
  let vpsSecret: string | undefined;
  try { vpsSecret = VPS_MANUAL_CHECK_SECRET.value(); } catch { vpsSecret = process.env.VPS_MANUAL_CHECK_SECRET; }

  if (!vpsUrl || !vpsSecret) {
    logger.warn('VPS manual check not configured, executing locally', { hasUrl: !!vpsUrl, hasSecret: !!vpsSecret });
  }

  if (vpsUrl && vpsSecret) {
    try {
      const resp = await fetch(`${vpsUrl}/api/manual-check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${vpsSecret}`,
        },
        body: JSON.stringify({ website, checkType }),
        signal: AbortSignal.timeout(CONFIG.VPS_MANUAL_CHECK_TIMEOUT_MS),
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`VPS returned ${resp.status}: ${errBody}`);
      }
      return await resp.json();
    } catch (err) {
      logger.warn('VPS manual check proxy failed, falling back to local execution', { error: String(err) });
    }
  }

  // Only the runner knows the latest ping, and there is no address to probe.
  if (checkType === "heartbeat") return heartbeatNoVerdict("The monitoring server did not answer");

  // Fallback: execute locally (no static IP)
  return checkType === "tcp"
    ? checkTcpEndpoint(website)
    : checkType === "udp"
      ? checkUdpEndpoint(website)
      : checkType === "ping"
        ? checkPingEndpoint(website)
        : checkType === "websocket"
          ? checkWebSocketEndpoint(website)
          : checkRestEndpoint(website);
}
