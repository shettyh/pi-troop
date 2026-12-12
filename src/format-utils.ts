/**
 * Shared formatting helpers used across controller, CLI, and extension modules.
 */

export function shortSha(
  sha: string | undefined,
  fallback = "unknown",
): string {
  if (!sha) return fallback;
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

export function formatUsd(
  cost: number,
  opts?: { emptyWhenZero?: boolean },
): string {
  if (!Number.isFinite(cost) || cost <= 0) {
    return opts?.emptyWhenZero ? "" : "$0.00";
  }
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m${String(secs).padStart(2, "0")}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, "0")}m`;
}

export function formatOptionalDurationMs(
  ms: number | undefined,
): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  return formatDurationMs(ms);
}
