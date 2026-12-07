import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import { appendFile, readFile, cp, mkdir } from "node:fs/promises";
import { watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { createController } from "./controller.mjs";
import { threadFileKey } from "./io.mjs";
import { effective, idleChoices, lastUse, outlook, tone } from "./policy.mjs";
import { Guest } from "./mcp.mjs";
import { autoLaunch, launchProject, launchSandbox } from "./launch.mjs";
import { stageAttachments, sweepAttachments } from "./attachments.mjs";
import { createEnvironments } from "./environments.mjs";
import { createGitHub } from "./github.mjs";
import { launchOptions, resolveLaunch } from "./cloud.mjs";
import { sizeChoices, sizeName, sizeSpecs } from "./sizes.mjs";
class PluginError extends Schema.TaggedError()("PluginError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}
const call = (operation, run) =>
  Effect.tryPromise({ try: run, catch: (cause) => new PluginError({ operation, cause }) });
const action = (id, label, command, input = {}) => ({ id, label, command, input });
const field = (name, label, kind = "text", value) => ({
  name: name.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase()),
  label,
  kind,
  ...(value === undefined ? {} : { value }),
});
const form = (id, label, command, fields, input = {}) => ({
  id,
  kind: "form",
  label,
  command,
  fields,
  input,
});
const descriptor = (
  id,
  title,
  run,
  { agent = false, permission = "environment:maintain" } = {},
) => ({
  id,
  title,
  description: title,
  permission,
  agent,
  // A reply must carry a JSON payload: a command that answers nothing answers null, or the host
  // cannot read the reply and stops the plugin.
  run: (input) =>
    call(
      id,
      async () =>
        bounded(
          (await run(
            Object.fromEntries(
              Object.entries(input).map(([key, value]) => [
                key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()),
                value,
              ]),
            ),
          )) ?? null,
        ),
    ),
});
// The host ends a plugin whose reply exceeds its 1 MiB message limit (and stops it for good after
// a few such ends), so an oversized reply is refused here instead, as an ordinary error.
const REPLY_LIMIT = 900 * 1024;
function bounded(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > REPLY_LIMIT)
    throw new Error("Reply too large for the plugin host");
  return value;
}
/**
 * A launch as the steps a person waits through. Each is a status block whose tone is the
 * step's state: success (done), warning (in progress), muted (not started), danger (failed).
 * Derived from what the row has durably reached, not from the reconciler's transient stage.
 */
const elapsed = (seconds) =>
  seconds >= 60
    ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
    : `${seconds}s`;
function launchSteps(row, live = null) {
  const done = [
    Boolean(row.ref),
    Boolean(row.ref) && (row.driverCheckout ? Boolean(row.workspace) : Boolean(row.bootstrapped)),
    Boolean(row.threadId) && row.state === "running",
  ];
  const steps = [
    { id: "step-sandbox", label: "Start sandbox" },
    {
      id: "step-environment",
      label: "Prepare environment",
      detail: "A project's first sandbox also runs its setup script",
    },
    { id: "step-agent", label: "Start the agent" },
  ];
  const active = done.indexOf(false);
  return steps.map(({ detail, ...step }, index) => ({
    ...step,
    kind: "status",
    tone: done[index]
      ? "success"
      : index !== active
        ? "muted"
        : row.state === "error"
          ? "danger"
          : "warning",
    ...(index === active && (row.error || live || detail)
      ? { detail: row.error ?? (live ? `${live.phase} · ${elapsed(live.seconds)}` : detail) }
      : {}),
    actions: [],
  }));
}
const span = (minutes) =>
  minutes >= 120 ? `${Math.round(minutes / 60)} h` : minutes >= 60 ? "1 h" : `${minutes} min`;
const day = 86400000;
const date = (at) => new Date(at).toISOString().slice(0, 10);
const repositoryName = (url) => (url ?? "").replace(/\.git$/, "").split("/").at(-1);
/** Sandboxes unused for `archiveDays`: out of the sidebar, restorable until they are deleted. */
function archived(state, time) {
  const rows = state.rows
    .filter((row) => row.archivedAt && row.state !== "deleted")
    .sort((a, b) => lastUse(b) - lastUse(a));
  const { archiveDays, deleteDays } = state.policy;
  return {
    title: "Archived sandboxes",
    blocks: [
      {
        id: "about",
        kind: "text",
        text:
          (rows.length
            ? `Sandbox chats unused for ${archiveDays} days leave the sidebar and wait here.`
            : `No archived sandboxes. Sandbox chats unused for ${archiveDays} days move here.`) +
          (deleteDays > 0
            ? ` After ${deleteDays} days unused they are deleted; their files are backed up first.`
            : "") +
          " Restore puts one back in the sidebar, stopped, with its saved chat readable; Resume also starts it. Pinned sandboxes are never archived.",
      },
      ...(rows.length
        ? [
            {
              id: "rows",
              kind: "table",
              columns: ["Chat", "Project", "Last used", "Deleted"],
              rows: rows.map((row) => ({
                id: row.id,
                cells: [
                  row.title ?? row.name ?? "Sandbox",
                  row.projectTitle ?? repositoryName(row.repository),
                  date(lastUse(row)),
                  deleteDays > 0
                    ? `in ${Math.max(0, Math.ceil((lastUse(row) + deleteDays * day - time) / day))} days`
                    : "Never",
                ],
                actions: [
                  action("restore", "Restore", "unarchive", { id: row.id }),
                  action("resume", "Resume", "state", {
                    id: row.id,
                    state: "running",
                    reason: "explicit",
                  }),
                  {
                    ...action("delete", "Delete", "state", {
                      id: row.id,
                      state: "deleted",
                      confirm: true,
                    }),
                    confirm: "Delete this sandbox now? Its files are backed up first.",
                  },
                ],
              })),
            },
          ]
        : []),
    ],
  };
}
/** The sandbox's row on its thread: state, when it will stop, and the controls for both. */
function sandboxStatus(row, { policy, sizes, defaultSize }, time) {
  const mine = effective(policy, row);
  const size =
    sizes.find((candidate) => candidate.id === row.size) ??
    sizes.find((candidate) => candidate.id === defaultSize);
  const next = outlook(row, time, mine);
  const left = next ? span(Math.max(1, Math.ceil((next.at - time) / 60000))) : null;
  const label = !next
    ? `Sandbox ${row.state}`
    : next.reason === "idle"
      ? `Sandbox idle · stops in ${left}`
      : next.reason === "waiting"
        ? `Sandbox waiting for you · stops in ${left}`
        : next.reason === "settled"
          ? `Sandbox settled · stops in ${left}`
          : `Sandbox kept awake for ${left}`;
  const options = [...new Set([...idleChoices, mine.idleMinutes])].sort((a, b) => a - b);
  return {
    id: row.id.replace(/^[0-9]/, "s$&"),
    kind: "status",
    environmentId: row.environmentId,
    tone: tone(row.state),
    label,
    detail:
      row.error ??
      `Stops after ${span(mine.idleMinutes)} without activity, or once its threads are settled. Using the thread starts it again.`,
    actions:
      row.state === "deleted"
        ? []
        : [
            {
              ...action("state", row.state === "stopped" ? "Resume" : "Stop", "state", {
                id: row.id,
                state: row.state === "stopped" ? "running" : "stopped",
              }),
              ...(row.state === "stopped"
                ? {}
                : { confirm: "Stop the sandbox after retaining its thread history?" }),
            },
            {
              ...action("idle", "Idle stop", "idle", { id: row.id }),
              choice: {
                name: "minutes",
                value: String(mine.idleMinutes),
                options: options.map((minutes) => ({
                  label: span(minutes),
                  value: String(minutes),
                })),
              },
            },
            {
              ...action("size", "Size", "size", { id: row.id }),
              choice: (({ choices, create }) => ({
                name: "size",
                value: size.id,
                options: choices,
                create,
              }))(sizeChoices(sizes)),
            },
          ],
  };
}
const minutesAgo = (time, at) => `${Math.max(0, Math.round((time - at) / 60000))} min ago`;
// One row per quoted profile: the last accepted quote, its age and validity, and any failed refresh.
function quoteRows(state, time = Date.now()) {
  return state.profiles
    .filter((p) => p.pricing === "provider")
    .map((p) => {
      const q = p.quote;
      return {
        id: p.id,
        cells: [
          p.id,
          q
            ? `${q.label}: ${q.rate} ${q.currency} per ${q.unit}${q.rounding === "up" ? ", each session rounded up" : ""}`
            : "No accepted quote",
          q
            ? `Provider quote from ${minutesAgo(time, q.quotedAt)}, ${q.validUntil > time ? "valid" : "expired"}`
            : "None",
          p.quoteError
            ? `Refresh failed ${minutesAgo(time, p.quoteError.at)}: ${p.quoteError.message}`
            : "Last refresh succeeded",
        ],
        actions: [],
      };
    });
}
function settings(controller, environments = [], status = []) {
  const state = controller.snapshot();
  const ids = environments.map((environment) => environment.id);
  const movedEnvironment = (id, to) => {
    const order = ids.filter((entry) => entry !== id);
    order.splice(to, 0, id);
    return order;
  };
  return {
    title: "Sandboxes",
    blocks: [
      {
        id: "intro",
        kind: "text",
        text: "Each sandbox runs its own T3 environment. Use an image or Boat snapshot containing this plugin host build and your chosen agent tools. Start a sandbox here, then pair to open its thread. Docker is reachable from this computer only; use a provider HTTPS URL or a tailnet URL for your phone.",
      },
      {
        id: "environments-about",
        kind: "text",
        text: "Environments are what a new chat's sandbox starts with: its repositories, a setup script (run once, then saved as a snapshot that later sandboxes start from, rebuilt when the script changes or after a week), a start script (run on every start and resume), environment variables and a size. Pick one, and add or change them, from the Environment control under the message box; picking one fills in its repositories, which you can still change per chat.",
      },
      {
        id: "environments",
        kind: "table",
        columns: ["Environment", "Repositories", "Size", "Snapshot"],
        rows: environments.map((environment, index) => {
          const snapshot = status[index]?.snapshot;
          return {
            id: environment.id,
            cells: [
              environment.name,
              environment.repositories.join(", ") || "None",
              environment.size || "Default",
              !environment.setup.trim()
                ? "No setup script"
                : snapshot
                  ? `${snapshot.created.slice(0, 10)}${snapshot.current ? "" : " (rebuilds next start)"}`
                  : "Built by the next sandbox",
            ],
            actions: [
              ...(index > 0
                ? [
                    action("up", "Move up", "environment-order", {
                      order: movedEnvironment(environment.id, index - 1),
                    }),
                  ]
                : []),
              ...(index < environments.length - 1
                ? [
                    action("down", "Move down", "environment-order", {
                      order: movedEnvironment(environment.id, index + 1),
                    }),
                  ]
                : []),
              ...(snapshot
                ? [action("reset", "Rebuild snapshot", "environment-reset", { id: environment.id })]
                : []),
              ...(environment.id === "default"
                ? []
                : [action("delete", "Delete", "environment-delete", { id: environment.id })]),
            ],
          };
        }),
      },
      {
        id: "sizes-about",
        kind: "text",
        text: "Sizes are the CPU and memory presets a sandbox can run with. New sandboxes use the size of their environment, or the default; a running sandbox can be switched from its thread's panel.",
      },
      {
        id: "sizes",
        kind: "table",
        columns: ["Size", "CPU cores", "Memory", "Default"],
        rows: state.sizes.map((size, index, sizes) => {
          const ids = sizes.map((entry) => entry.id);
          const moved = (to) => {
            const order = ids.filter((id) => id !== size.id);
            order.splice(to, 0, size.id);
            return order;
          };
          return {
            id: size.id,
            cells: [
              size.id,
              String(size.cpus),
              `${size.memoryGb} GB`,
              size.id === state.defaultSize ? "Default" : "",
            ],
            actions: [
              ...(index > 0
                ? [action("up", "Move up", "size-order", { order: moved(index - 1) })]
                : []),
              ...(index < sizes.length - 1
                ? [action("down", "Move down", "size-order", { order: moved(index + 1) })]
                : []),
              ...(size.id === state.defaultSize
                ? []
                : [
                    action("default", "Make default", "size-default", { id: size.id }),
                    action("delete", "Delete", "size-delete", { id: size.id }),
                  ]),
            ],
          };
        }),
      },
      form("size", "Save size", "size-save", [
        field("id", "Name (a new name adds a size, an existing one changes it)"),
        field("cpus", "CPU cores", "number", 4),
        field("memoryGb", "Memory (GB)", "number", 16),
      ]),
      {
        id: "resources",
        kind: "table",
        columns: ["Thread", "ID", "Profile", "State", "Retention"],
        rows: state.rows.slice(-500).map((r) => ({
          id: r.id,
          cells: [
            r.title ?? r.name,
            r.id,
            r.profile,
            r.error ?? r.state,
            r.retainedAt ? "Transcript saved locally" : "Not exported yet",
          ],
          actions:
            r.state === "deleted"
              ? []
              : [
                  action("stop", "Stop", "state", { id: r.id, state: "stopped" }),
                  action("resume", "Resume", "state", { id: r.id, state: "running" }),
                  action("pair", "Pair client", "pair", { id: r.id }),
                  action("pin", r.pinned ? "Unpin" : "Pin", "pin", {
                    id: r.id,
                    pinned: !r.pinned,
                  }),
                ],
        })),
      },
      form("profile", "Save provider profile", "profile", [
        field("id", "Profile name"),
        {
          name: "driver",
          label: "Driver",
          kind: "select",
          options: ["docker", "boat", "external"].map((value) => ({ label: value, value })),
        },
        {
          name: "pricing",
          label: "Price source",
          kind: "select",
          options: [
            { label: "Typed hourly rate", value: "" },
            { label: "Provider quote (external driver)", value: "provider" },
          ],
        },
        {
          name: "choice",
          label: "Resource choice from the provider quote",
          kind: "select",
          options: [{ label: "First choice the provider lists", value: "" }].concat(
            state.profiles
              .filter((p) => p.quote)
              .flatMap((p) =>
                p.quote.choices.map((c) => ({
                  label: `${p.id}: ${c.label} (${c.rate} ${p.quote.currency} per ${p.quote.unit})`,
                  value: c.id,
                })),
              ),
          ),
        },
        field("image", "Docker image or Boat snapshot"),
        field("environment", "Boat environment (blank injects no credentials)"),
        field("url", "Tailnet URL override ({id} is replaced)"),
        field("controllerUrl", "Reachable controller URL (optional, for guest controls)"),
        field("t3Command", "T3 executable in image", "text", "t3"),
        field("executable", "External driver executable"),
        field("rehomePath", "Optional Rehome plugin path inside guest image"),
        field(
          "hourlyRate",
          "Hourly rate for estimated cost and budget (typed rate only)",
          "number",
          0,
        ),
        field("endpoint", "External driver HTTPS endpoint"),
        field("token", "External driver bearer key", "password"),
      ]),
      form("create", "Create sandbox and start thread", "create", [
        {
          name: "profile",
          label: "Provider profile",
          kind: "select",
          options: state.profiles.map((profile) => ({ label: profile.id, value: profile.id })),
        },
        field("repository", "Pushed Git remote"),
        field("base", "Full pushed commit SHA"),
        field("title", "Thread title"),
        field("message", "First message (optional)"),
      ]),
      form(
        "policy",
        "Save cost policy",
        "policy",
        Object.entries(state.policy).map(([key, value]) =>
          field(key, key, typeof value === "boolean" ? "boolean" : "number", value),
        ),
      ),
      form("adopt", "Adopt an orphaned sandbox", "adopt", [
        field("id", "Orphan sandbox ID"),
        field("repository", "Git remote"),
        field("base", "Full pushed base commit SHA"),
        field("title", "Thread title"),
      ]),
      form("awake", "Keep awake or clear", "awake", [
        field("id", "Sandbox ID"),
        field("hours", "Hours (0 clears, maximum 24)", "number", 1),
      ]),
      form("delete", "Permanently delete sandbox", "delete", [
        field("id", "Sandbox ID"),
        field(
          "confirm",
          "I understand this permanently deletes the checkout and guest thread data. Transcripts exclude workspace files.",
          "boolean",
          false,
        ),
      ]),
      { id: "stop-all", kind: "actions", actions: [action("stop-all", "Stop all", "stop-all")] },
      {
        id: "retention",
        kind: "text",
        text: "Before a controlled stop, all guest thread transcripts are exported to this plugin’s private data directory. Stop preserves provider disk; Delete permanently removes it. Keep the plugin enabled until every sandbox has stopped. Provider deadlines still apply if the controller is offline. Monthly budget caps refuse creation when spend cannot be verified. Docker has no independent provider deadline.",
      },
    ],
  };
}
export default {
  apiVersion: 1,
  id: "sandboxes",
  name: "Sandboxes",
  version: "0.1.1",
  description: "On-demand thread environments with bounded leases and retained history.",
  activate: (context) =>
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded();
      const guestConfig = yield* call("guest-config", async () => {
        try {
          return JSON.parse(
            await readFile(join(context.dataDirectory, "..", "..", "plugins-guest.json"), "utf8"),
          );
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      });
      if (guestConfig?.mode === "guest") {
        const status = async () => {
          try {
            return JSON.parse(await readFile(join(context.dataDirectory, "status.json"), "utf8"));
          } catch {
            return {
              state: "running",
              detail: "Controller status unavailable; provider deadline remains in force.",
            };
          }
        };
        const remote = async (command, input) => {
          if (!guestConfig.controllerUrl)
            throw new Error("Manage this sandbox from its controller");
          const response = await fetch(
            `${guestConfig.controllerUrl}/api/plugins/sandboxes/control`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${guestConfig.key}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ id: guestConfig.sandboxId, command, input }),
              signal: AbortSignal.timeout(15000),
            },
          );
          if (!response.ok) throw new Error("Controller unavailable");
          return null;
        };
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            watch(context.dataDirectory, () => {
              Effect.runFork(PubSub.publish(changes, undefined));
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );
        return {
          changes: Stream.fromPubSub(changes),
          commands: [
            descriptor(
              "prepare-stop",
              "Pause sandbox threads and capture checkpoints",
              async () => {
                if (!context.threads)
                  throw new Error("Thread portability host capability required");
                const tokenText = await readFile(
                  join(context.dataDirectory, "controller-token"),
                  "utf8",
                );
                const g = new Guest("http://127.0.0.1:3773", tokenText.trim());
                const threads = await g.threads();
                for (const thread of threads.filter((t) => t.relationshipToParent !== "subagent"))
                  await Effect.runPromise(
                    context.threads.export({
                      threadId: thread.threadId,
                      file: join(
                        context.dataDirectory,
                        `pause-${threadFileKey(thread.threadId)}.json`,
                      ),
                    }),
                  );
                return null;
              },
              { agent: true, permission: "orchestration:operate" },
            ),
            descriptor(
              "activity",
              "Read committed sandbox activity",
              async () => ({
                ...(await Effect.runPromise(context.activity)),
                ...(context.environmentId
                  ? { environmentId: await Effect.runPromise(context.environmentId) }
                  : {}),
              }),
              { agent: true, permission: "orchestration:read" },
            ),
            descriptor("stop", "Stop sandbox", () => remote("stopped", {})),
            descriptor("awake", "Keep sandbox awake", (input) => remote("keep-awake", input), {
              agent: true,
            }),
          ],
          // The controller already shows this sandbox's state and its Stop/Resume control on
          // the same thread; the guest adds its own row only when it carries the stop control.
          views: !guestConfig.controllerUrl
            ? []
            : [
                {
                  id: "status",
                  title: "Sandbox",
                  location: "thread-details",
                  permission: "orchestration:read",
                  read: () =>
                    call("status", async () => {
                      const s = await status();
                      return {
                        title: "Sandbox",
                        blocks: [
                          {
                            id: "sandbox",
                            kind: "status",
                            tone: tone(s.state),
                            label: s.state,
                            detail: s.detail ?? "Dedicated sandbox environment",
                            actions: guestConfig.controllerUrl
                              ? [
                                  {
                                    ...action("stop", "Stop sandbox", "stop"),
                                    confirm:
                                      "Stop this sandbox? Its thread transcripts will be retained by the controller.",
                                  },
                                ]
                              : [],
                          },
                        ],
                      };
                    }),
                },
              ],
        };
      }
      const queue = yield* Queue.unbounded();
      const notify = () => {
        Effect.runFork(PubSub.publish(changes, undefined));
      };
      const secrets = Object.fromEntries(
        ["get", "set", "remove"].map((key) => [
          key,
          (...args) => Effect.runPromise(context.secrets[key](...args)),
        ]),
      );
      const github = createGitHub();
      const environments = yield* call("environments", () =>
        createEnvironments(context.dataDirectory, {
          canonical: async (name) => (await github.describe(name)).name,
        }),
      );
      const attachmentsDirectory = join(context.dataDirectory, "attachments");
      yield* call("attachments", () => sweepAttachments(attachmentsDirectory));
      const controller = yield* call("activate", async () =>
        createController({
          directory: context.dataDirectory,
          secrets,
          environment: async (row) => environments.forRow(row),
          // Why an operation failed, for the person running the controller; rows only carry
          // a generic message.
          diagnostic: (stage, cause) => {
            const line = `${new Date().toISOString()} ${stage ?? "operation"}: ${String(cause?.stack ?? cause).slice(0, 2000)}\n`;
            appendFile(join(context.dataDirectory, "diagnostics.log"), line, { mode: 0o600 }).catch(
              () => {},
            );
          },
          source: await readFile(fileURLToPath(import.meta.url), "utf8"),
          changed: notify,
          preserve: async (row, threads) => {
            const peers = context.plugins ? await Effect.runPromise(context.plugins.list()) : [];
            if (!peers.some((p) => p.id === "rehome" && p.commands.some((c) => c.id === "pull")))
              return false;
            const profile = controller.snapshot().profiles.find((p) => p.id === row.profile);
            if (!profile?.rehomePath) return false;
            const key = await secrets.get(`reporter-${row.id}`);
            for (const thread of threads.filter((t) => t.relationshipToParent !== "subagent")) {
              let result = await Effect.runPromise(
                context.plugins.run({
                  pluginId: "rehome",
                  commandId: "pull",
                  input: {
                    threadId: thread.threadId,
                    source: { url: row.url, key },
                    waitMs: 20000,
                  },
                }),
              );
              while (result.ok && result.state === "running")
                result = await Effect.runPromise(
                  context.plugins.run({
                    pluginId: "rehome",
                    commandId: "status",
                    input: { moveId: result.moveId, waitMs: 20000 },
                  }),
                );
              if (!result.ok || result.state !== "done") return false;
            }
            return true;
          },
        }),
      );
      yield* Effect.addFinalizer(() => call("close", () => controller.close()).pipe(Effect.ignore));
      yield* Stream.fromQueue(queue).pipe(
        Stream.runForEach(() => call("reconcile", () => controller.tick()).pipe(Effect.ignore)),
        Effect.forkScoped,
      );
      yield* Queue.offer(queue, undefined).pipe(
        Effect.repeat(Schedule.spaced("30 seconds")),
        Effect.forkScoped,
      );
      // A launch in progress is being watched: refresh its steps and output every few seconds.
      yield* Effect.sync(() => {
        if (controller.snapshot().rows.some((row) => row.state === "starting")) notify();
      }).pipe(Effect.repeat(Schedule.spaced("3 seconds")), Effect.forkScoped);
      const mutate = async (fn) => {
        const result = await fn();
        Effect.runFork(Queue.offer(queue, undefined));
        return result ?? null;
      };
      return {
        beforeRemove: () =>
          call("before-remove", async () => {
            if (controller.snapshot().rows.some((row) => row.state !== "deleted"))
              throw new Error(
                "Stop and delete managed sandboxes before disabling or removing this plugin.",
              );
            const archive = join(context.dataDirectory, "..", "..", "sandbox-archives");
            await mkdir(archive, { recursive: true, mode: 0o700 });
            try {
              await cp(join(context.dataDirectory, "transcripts"), archive, {
                recursive: true,
                force: false,
              });
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }),
        changes: Stream.fromPubSub(changes),
        commands: [
          descriptor("launch", "Start a sandboxed project thread", (input) =>
            mutate(() => launchSandbox(controller, input)),
          ),
          descriptor("launch-options", "What a new sandbox can be started with", async (input) => {
            const { policy, profiles, sizes, defaultSize } = controller.snapshot();
            if (!policy.autoSandbox || !profiles.length) return null;
            return launchOptions({
              environments,
              github,
              sizes: profiles[0]?.capabilities?.resize ? sizes : [],
              defaultSize,
              input,
            });
          }),
          // The host shows a failed command without its reason, so a client that says it reads
          // notices gets the refusal as one. Any other client must see a failure: it would take
          // an answer it does not know as leave to run the message on this machine.
          descriptor("auto-launch", "Start a new chat in its own sandbox", (input) =>
            mutate(() =>
              autoLaunch(
                controller,
                input,
                async (requestId, attachments) =>
                  stageAttachments({
                    directory: join(attachmentsDirectory, requestId),
                    base: await Effect.runPromise(context.httpBaseUrl),
                    attachments,
                  }),
                (picks) => resolveLaunch({ environments, github, input: picks }),
              ),
            ).catch((error) => {
              if (input.notices !== true) throw error;
              return {
                $t3: "notice",
                tone: "danger",
                text: String(error?.message || "The sandbox could not be started.").slice(0, 500),
              };
            }),
          ),
          descriptor("environment-save", "Save a sandbox environment", async (input) => {
            await environments.save(input);
            notify();
            return null;
          }),
          descriptor("environment-delete", "Remove a sandbox environment", async (input) => {
            await environments.remove(String(input.value ?? input.id ?? ""));
            notify();
            return null;
          }),
          descriptor("environment-order", "Reorder sandbox environments", async (input) => {
            await environments.reorder(input.order);
            notify();
            return null;
          }),
          descriptor("environment-reset", "Rebuild environment snapshot", async (input) => {
            const environment = await environments.find(String(input.id ?? ""));
            if (!environment) throw new Error("That environment no longer exists");
            await controller.environmentStatus({ ...environment, reset: true });
            notify();
            return null;
          }),
          descriptor("cancel", "Cancel provisioning and delete sandbox", (input) =>
            mutate(() => controller.action(input.id, "deleted", { confirm: true })),
          ),
          descriptor("profile", "Configure provider profile", (input) =>
            controller.configure(input),
          ),
          descriptor("adopt", "Adopt orphaned sandbox", (input) => controller.adopt(input)),
          descriptor("policy", "Configure sandbox policy", (input) => controller.setPolicy(input)),
          descriptor("create", "Create sandbox", (input) => mutate(() => controller.create(input))),
          descriptor(
            "touch",
            "Count a client viewing a sandbox thread as activity",
            async (input) => controller.touch(String(input.environmentId ?? "")),
            { permission: "orchestration:read" },
          ),
          descriptor(
            "transcript",
            "Read the saved copy of a sandbox thread",
            async (input) =>
              controller.transcript(String(input.threadId ?? ""), {
                cursor: Number(input.cursor ?? 0),
              }),
            { permission: "orchestration:read" },
          ),
          descriptor(
            "list",
            "List sandbox states",
            async () =>
              controller
                .snapshot()
                .rows.map(({ id, state, title, profile }) => ({ id, state, title, profile })),
            { agent: true, permission: "orchestration:read" },
          ),
          descriptor("size", "Change a sandbox's CPU and memory", (input) =>
            mutate(async () => {
              await controller.action(input.id, "size", input);
              const size = controller.snapshot().sizes.find((entry) => entry.id === input.size);
              return {
                $t3: "thread-notice",
                text: `Sandbox size changed to ${sizeName(size)} (${sizeSpecs(size)})`,
              };
            }),
          ),
          descriptor("size-save", "Save a sandbox size", async (input) => {
            const renamed = await controller.saveSize(input);
            if (renamed) await environments.renameSize(renamed.from, renamed.to);
            return null;
          }),
          descriptor("size-delete", "Delete a sandbox size", (input) =>
            controller.removeSize(input.value ?? input.id),
          ),
          descriptor("size-order", "Reorder the sandbox sizes", (input) =>
            controller.reorderSizes(input.order),
          ),
          descriptor("size-default", "Set the default sandbox size", (input) =>
            controller.setDefaultSize(input.id),
          ),
          descriptor("idle", "Set how long this sandbox may sit idle", (input) =>
            mutate(async () => {
              await controller.action(input.id, "idle", input);
              const row = controller.snapshot().rows.find((entry) => entry.id === input.id);
              return { $t3: "thread-notice", text: `Idle stop set to ${span(row.idleMinutes)}` };
            }),
          ),
          descriptor("state", "Stop or resume sandbox", (input) =>
            mutate(() => controller.action(input.id, input.state, input)),
          ),
          descriptor(
            "awake",
            "Keep sandbox awake or clear",
            (input) => mutate(() => controller.action(input.id, "keep-awake", input)),
            { agent: true },
          ),
          descriptor("unarchive", "Restore an archived sandbox to the sidebar", (input) =>
            mutate(() => controller.action(input.id, "unarchive", input)),
          ),
          descriptor("pin", "Pin or unpin sandbox", (input) =>
            mutate(() => controller.action(input.id, "pin", input)),
          ),
          descriptor("delete", "Permanently delete sandbox", (input) =>
            mutate(() => controller.action(input.id, "deleted", input)),
          ),
          descriptor("pair", "Issue one-time sandbox pairing URL", async (input) => ({
            $t3: "secret",
            label: "Sandbox pairing URL",
            value: await controller.pair(input.id),
          })),
          descriptor("stop-all", "Stop all sandboxes", async () =>
            mutate(async () => {
              for (const r of controller.snapshot().rows)
                if (r.state !== "deleted") await controller.action(r.id, "stopped");
            }),
          ),
        ],
        views: [
          {
            id: "launcher",
            title: "New sandbox",
            location: "environment-launcher",
            permission: "environment:maintain",
            autoLaunch: "auto-launch",
            autoLaunchOptions: "launch-options",
            read: (input = {}) =>
              call("launcher", async () => {
                const state = controller.snapshot();
                const row = state.rows.find((row) => row.id === input.requestId);
                if (row) {
                  const live = await controller.progress(row.id);
                  return {
                    title: "New sandbox",
                    blocks: [
                      ...launchSteps(row, live),
                      // The tail of what the environment's setup is printing.
                      ...(live?.log
                        ? [{ id: "output", kind: "code", text: live.log.slice(-4000) }]
                        : []),
                      {
                        id: "control",
                        kind: "actions",
                        actions:
                          row.state === "error"
                            ? [
                                action("retry", "Retry", "state", { id: row.id, state: "running" }),
                                action("cancel", "Cancel", "cancel", { id: row.id }),
                              ]
                            : row.state === "starting"
                              ? [action("cancel", "Cancel", "cancel", { id: row.id })]
                              : [],
                      },
                    ],
                  };
                }
                if (!state.profiles.length)
                  return {
                    title: "New sandbox",
                    blocks: [
                      {
                        id: "configure",
                        kind: "text",
                        text: "Configure a provider profile in Settings → Extensions → Sandboxes first.",
                      },
                    ],
                  };
                if (input.hasAttachments)
                  return {
                    title: "New sandbox",
                    blocks: [
                      {
                        id: "attachments",
                        kind: "text",
                        text: "Start with a text-only first message. Remove draft attachments and local context before choosing New sandbox.",
                      },
                    ],
                  };
                const project = await launchProject(input);
                return {
                  title: "New sandbox",
                  blocks: [
                    {
                      id: "scope",
                      kind: "text",
                      text: "The controller starts this thread from a pushed commit. Uncommitted local work stays here. After Send, provisioning continues if you lock your phone.",
                    },
                    form(
                      "launch",
                      "Send and start sandbox",
                      "launch",
                      [
                        {
                          name: "profile",
                          label: "Provider profile",
                          kind: "select",
                          required: true,
                          value: state.profiles[0].id,
                          options: state.profiles.map((p) => ({ label: p.id, value: p.id })),
                        },
                        field("title", "Thread title", "text", String(input.title ?? "Sandbox")),
                        field("base", "Pushed base commit", "text", project.base),
                        field("message", "First message", "text", String(input.message ?? "")),
                      ],
                      {
                        projectDirectory: project.directory,
                        requestId: input.requestId,
                        modelSelection: input.modelSelection ?? null,
                        runtimeMode: input.runtimeMode ?? null,
                      },
                    ),
                  ],
                };
              }),
          },
          {
            id: "environments",
            title: "Managed sandbox environments",
            location: "managed-environments",
            permission: "environment:maintain",
            read: () =>
              Effect.succeed({
                title: "Managed sandbox environments",
                blocks: controller
                  .snapshot()
                  // Deleted sandboxes go first, so they cannot push live ones out of the window.
                  // Archived sandboxes have their own list, so they never crowd live ones out.
                  .rows.filter(
                    (row) =>
                      row.environmentId && row.url && row.state !== "deleted" && !row.archivedAt,
                  )
                  .slice(-100)
                  .map((row) => ({
                    id: row.id.replace(/^[0-9]/, "s$&"),
                    kind: "environment",
                    environmentId: row.environmentId,
                    // Clients show this as the environment's name ("Starting Sandbox").
                    label: "Sandbox",
                    url: row.url,
                    // Reachable as soon as its server is up, a moment before its thread is.
                    state: row.state === "starting" && row.bootstrapped ? "running" : row.state,
                    ...(row.threadId ? { threadId: row.threadId } : {}),
                    // What the sandbox's sidebar rows looked like when the controller last read
                    // them, so a device that is not connected shows them as they are now.
                    ...(row.activity?.shell && row.state !== "deleted"
                      ? { shell: row.activity.shell }
                      : {}),
                    launchRequestId: row.id,
                    connect: action("connect", "Connect", "pair", { id: row.id }),
                    // Clients run this when the user turns to a thread of a stopped sandbox.
                    ...(row.state === "stopped" && !row.orphan
                      ? {
                          resume: action("resume", "Resume", "state", {
                            id: row.id,
                            state: "running",
                          }),
                        }
                      : {}),
                  })),
              }),
          },
          {
            id: "managed-status",
            title: "Managed sandboxes",
            location: "thread-details",
            permission: "orchestration:read",
            read: () =>
              Effect.succeed({
                title: "Managed sandboxes",
                blocks: controller
                  .snapshot()
                  .rows.filter(
                    (row) => row.environmentId && row.state !== "deleted" && !row.archivedAt,
                  )
                  .slice(-100)
                  .map((row) => sandboxStatus(row, controller.snapshot(), Date.now())),
              }),
          },
          {
            id: "archived",
            title: "Archived sandboxes",
            location: "archived-threads",
            permission: "environment:maintain",
            read: () => Effect.succeed(archived(controller.snapshot(), Date.now())),
          },
          {
            id: "settings",
            title: "Sandboxes",
            location: "settings-page",
            permission: "environment:maintain",
            read: () =>
              call("settings", async () => {
                const list = await environments.list();
                const status = await Promise.all(
                  list.map((environment) =>
                    controller.environmentStatus(environment).catch(() => null),
                  ),
                );
                return settings(controller, list, status);
              }),
          },
          {
            id: "usage",
            title: "Sandbox usage",
            location: "usage",
            permission: "orchestration:read",
            read: () =>
              Effect.succeed({
                title: "Sandbox usage",
                blocks: [
                  {
                    id: "cost",
                    kind: "text",
                    text: `Estimated month total: $${controller.usage().monthCost.toFixed(2)}. Each sandbox keeps the typed rate or provider quote it was created with; provider invoices are authoritative.`,
                  },
                  {
                    id: "quotes",
                    kind: "table",
                    columns: ["Profile", "Quoted price", "Source", "Refresh"],
                    rows: quoteRows(controller.snapshot()),
                  },
                  {
                    id: "resources",
                    kind: "table",
                    columns: ["Thread", "Runtime hours", "Estimated cost"],
                    rows: controller.usage().items.map((item) => ({
                      id: item.id,
                      cells: [
                        item.title ?? item.id,
                        (item.seconds / 3600).toFixed(2),
                        item.rateKnown ? "$" + item.cost.toFixed(2) : "No rate or quote",
                      ],
                      actions: [],
                    })),
                  },
                ],
              }),
          },
        ],
        handleHttp: (request) =>
          call("control", async () => {
            if (
              request.method !== "POST" ||
              new URL(request.url).pathname.split("/").at(-1) !== "control"
            )
              return new Response(null, { status: 404 });
            const text = await request.text();
            if (text.length > 8192) return new Response(null, { status: 413 });
            const body = JSON.parse(text);
            if (!/^[a-f0-9-]{36}$/.test(body.id)) return new Response(null, { status: 400 });
            const expected = await secrets.get(`reporter-${body.id}`);
            const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
            if (
              !expected ||
              Buffer.byteLength(expected) !== Buffer.byteLength(supplied) ||
              !timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))
            )
              return new Response(null, { status: 401 });
            if (!["stopped", "keep-awake"].includes(body.command))
              return new Response(null, { status: 403 });
            await mutate(() => controller.action(body.id, body.command, body.input ?? {}));
            return Response.json({ accepted: true });
          }),
      };
    }),
};
