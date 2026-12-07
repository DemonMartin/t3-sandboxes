export const defaults = Object.freeze({
  idleMinutes: 60,
  waitingMinutes: 60,
  unattendedMinutes: 120,
  continuousMinutes: 720,
  // A sandbox unused this long leaves the sidebar for the archive, where it can be restored;
  // one unused this long is deleted. Both count from its last use; 0 turns either off.
  archiveDays: 3,
  deleteDays: 14,
  deleteOnThreadDelete: true,
  maxRunning: 3,
  monthlyBudget: 0,
  // Every new chat starts in its own sandbox unless the draft opts out.
  autoSandbox: true,
});
const booleans = new Set(["deleteOnThreadDelete", "autoSandbox"]);
export function policy(input = {}) {
  const result = { ...defaults, ...input };
  for (const [key, value] of Object.entries(result)) {
    if (booleans.has(key)) {
      if (typeof value !== "boolean") throw new Error(`Invalid policy: ${key}`);
    } else if (
      !Object.hasOwn(defaults, key) ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 525600
    )
      throw new Error(`Invalid policy: ${key}`);
  }
  for (const key of [
    "idleMinutes",
    "waitingMinutes",
    "unattendedMinutes",
    "continuousMinutes",
    "maxRunning",
  ])
    if (result[key] < 1) throw new Error(`Invalid policy: ${key}`);
  return result;
}
/** When a stopped sandbox was last used: its stop, or later activity such as a restore. */
export function lastUse(row) {
  return Math.max(row.stoppedAt ?? 0, row.lastActivity ?? 0);
}
/** Idle windows offered per sandbox, in minutes. */
export const idleChoices = Object.freeze([10, 30, 60, 240, 720, 1440]);
/** The policy as it applies to one sandbox: its own idle window, and a lifetime that fits it. */
export function effective(p, row) {
  const idleMinutes = row.idleMinutes ?? p.idleMinutes;
  return {
    ...p,
    idleMinutes,
    continuousMinutes: Math.max(p.continuousMinutes, idleMinutes * 2),
  };
}
/** When a running sandbox will stop if nothing changes, and why; null while it is working. */
export function outlook(row, now, p) {
  const activity = row.activity;
  if (row.state !== "running" || !activity) return null;
  if (row.keepAwakeUntil > now) return { reason: "awake", at: row.keepAwakeUntil };
  if (activity.active && !activity.closed) return null;
  if (activity.waiting)
    return { reason: "waiting", at: (row.waitingSince ?? now) + p.waitingMinutes * 60000 };
  return { reason: activity.closed ? "settled" : "idle", at: idleSince(row, activity) + p.idleMinutes * 60000 };
}
/** When the sandbox last saw any use: work in it, a client looking at it, or its start. */
function idleSince(row, activity) {
  return Math.max(row.lastActivity ?? 0, activity?.lastActivity ?? 0, row.startedAt ?? 0);
}
export function decide(row, activity, now, p) {
  if (row.desired !== "running") return row.desired;
  if (now >= row.startedAt + p.continuousMinutes * 60000) return "stopped";
  if (row.keepAwakeUntil > now) return "running";
  if (!activity) return "unknown";
  // Settled threads get the same idle window as any other: a sandbox the user resumed to look
  // at or continue a settled thread must not stop under them (it used to stop after 2 minutes,
  // so opening such a thread again started it again, over and over).
  // With no thread left (the last one was deleted) there is nothing to come back to.
  if (activity.closed && !activity.threads?.length) return "stopped";
  if (activity.active && !activity.closed) return "running";
  if (activity.waiting && !activity.closed)
    return now >= (row.waitingSince ?? now) + p.waitingMinutes * 60000 ? "stopped" : "running";
  return now >= idleSince(row, activity) + p.idleMinutes * 60000 ? "stopped" : "running";
}
export function deadline(row, activity, now, p) {
  const hard = row.startedAt + p.continuousMinutes * 60000;
  const next =
    row.keepAwakeUntil > now
      ? row.keepAwakeUntil
      : activity?.active
        ? now + p.unattendedMinutes * 60000
        : activity?.waiting
          ? (row.waitingSince ?? now) + p.waitingMinutes * 60000
          : idleSince(row, activity) + p.idleMinutes * 60000;
  return Math.min(hard, next);
}
export function tone(state) {
  return state === "running"
    ? "success"
    : state === "stopped"
      ? "muted"
      : ["starting", "stopping", "deleting"].includes(state)
        ? "warning"
        : "danger";
}
