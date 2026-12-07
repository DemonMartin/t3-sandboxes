import { readFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { atomic, safeUrl, quote, threadFileKey } from "./io.mjs";
import { driver, bootstrap, pairingScript } from "./drivers.mjs";
import { Guest } from "./mcp.mjs";
import { policy, decide, deadline, effective, idleChoices, lastUse } from "./policy.mjs";
import { usage } from "./billing.mjs";
import { readQuote, snapshot } from "./pricing.mjs";
import { workspaceSafetyScript } from "./safety.mjs";
import { defaultSizes, sizeEntry } from "./sizes.mjs";
import { uploadAttachments } from "./attachments.mjs";
const DEFAULT_WORKSPACE = "/home/user/t3-sandbox/repo";
export async function createController({
  directory,
  secrets,
  source,
  changed = () => {},
  diagnostic = () => {},
  preserve = async () => false,
  environment = async () => ({}),
  drivers = driver,
  guest = (url, token) => new Guest(url, token),
  now = Date.now,
}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "ledger.json");
  let state;
  try {
    state = JSON.parse(await readFile(file, "utf8"));
    if (state.version !== 1 || !Array.isArray(state.rows) || !Array.isArray(state.profiles))
      throw new Error("Invalid ledger");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = { version: 1, owner: randomUUID(), policy: policy(), profiles: [], rows: [] };
    await atomic(file, state);
  }
  state.policy = policy(state.policy);
  state.sizes ??= structuredClone(defaultSizes);
  if (!state.sizes.some((size) => size.id === state.defaultSize))
    state.defaultSize = state.sizes[0].id;
  /** The preset a sandbox runs with; one whose preset was removed falls back to the default. */
  const sizeOf = (row) =>
    state.sizes.find((size) => size.id === row.size) ??
    state.sizes.find((size) => size.id === state.defaultSize);
  let tail = Promise.resolve();
  let saveTail = Promise.resolve();
  const workers = new Map();
  let closed = false;
  const serial = (fn) => {
    const result = tail.then(() => {
      if (closed) throw new Error("Controller closed");
      return fn();
    });
    tail = result.catch(() => {});
    return result;
  };
  // Clients reload every view of the plugin on a change notice, so one is sent only when the
  // saved state really differs from the last one sent, and at most once a second.
  let noticed = "";
  let noticeTimer = null;
  const notice = () => {
    if (noticeTimer) return;
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      const current = JSON.stringify(state);
      if (current === noticed) return;
      noticed = current;
      changed();
    }, 1000);
    noticeTimer.unref?.();
  };
  const save = async () => {
    const snapshot = structuredClone(state);
    const text = JSON.stringify(snapshot);
    // An unchanged state is not written again (the ledger is rewritten whole each time).
    if (text !== lastWritten) {
      lastWritten = text;
      saveTail = saveTail.then(() => atomic(file, snapshot));
    }
    await saveTail;
    notice();
  };
  let lastWritten = "";
  const profile = (id) => {
    const p = state.profiles.find((x) => x.id === id);
    if (!p) throw new Error("Missing profile");
    return p;
  };
  const getDriver = async (row) => {
    const p = profile(row.profile);
    return drivers({ ...p, token: await secrets.get(`provider-${p.id}`) });
  };
  // Asks a quoted profile's driver for a fresh price. A failure is kept on the
  // profile for display and returns null; callers decide whether that refuses.
  async function freshQuote(p, token, choice = p.choice) {
    try {
      const d = drivers({ ...p, token: token || (await secrets.get(`provider-${p.id}`)) });
      if (typeof d.quote !== "function") throw new Error("Driver does not support quotes");
      const quote = readQuote(await d.quote(), choice, now());
      p.quote = quote;
      delete p.quoteError;
      return quote;
    } catch (cause) {
      p.quoteError = { message: String(cause?.message ?? cause).slice(0, 200), at: now() };
      await save();
      return null;
    }
  }
  // Worker-side invariant: a quoted profile never creates or starts a resource
  // without an unexpired accepted price. An expired or missing snapshot is
  // refreshed for the same choice. The refresh is used only on identical billing
  // terms (currency, unit, rounding) at a per-unit rate no higher than accepted;
  // a change in terms can raise the minimum charge, so it needs a new request.
  // The caller cancels when the refresh fails or is not used, or the budget is reached.
  const terms = (price) => `${price.currency} per ${price.unit}, rounding ${price.rounding}`;
  async function validPrice(p, row, price) {
    if (p.pricing !== "provider") return { price: null };
    if (price && price.validUntil > now()) return { price };
    const quote = await freshQuote(p, undefined, row.choice);
    if (!quote) return { error: `provider quote failed: ${p.quoteError.message}` };
    if (price && terms(quote) !== terms(price))
      return {
        error: `the provider billing terms changed from ${terms(price)} to ${terms(quote)}; request again to accept them`,
      };
    if (price && quote.rate > price.rate)
      return {
        error: `the provider price rose from ${price.rate} to ${quote.rate} ${quote.currency} per ${quote.unit}; request again to accept it`,
      };
    if (
      state.policy.monthlyBudget > 0 &&
      usage(state.rows, state.profiles, now()).monthCost >= state.policy.monthlyBudget
    )
      return { error: "monthly estimated budget reached" };
    return { price: snapshot(quote) };
  }
  // Ends any open session, then opens one at the time start was requested with
  // the accepted price, and clears the pending resume.
  function closeSession(row, at = now()) {
    const last = row.sessions?.at(-1);
    if (last && last.end == null) last.end = at;
  }
  function openSession(row) {
    const at = row.startRequestedAt ?? now();
    closeSession(row, at);
    (row.sessions ??= []).push({
      start: at,
      end: null,
      ...(row.nextPrice ? { price: row.nextPrice } : {}),
    });
    row.resumeRequested = false;
    delete row.nextPrice;
    delete row.startRequestedAt;
    row.startedAt = at;
    row.lastActivity = now();
    row.bootstrapped = false;
    row.deadline = null;
  }
  const getGuest = async (row) => guest(row.url, await secrets.get(`guest-${row.id}`));
  const transcriptFile = (row, threadId) =>
    join(directory, "transcripts", row.id, `${threadFileKey(threadId)}.json`);
  // The controller keeps a copy of every sandbox thread, so any device can show a thread at once
  // while its sandbox is stopped or still starting. While a sandbox runs the copy is updated with
  // only the items after the last completed one; `full` reads every thread from the start (on
  // stop, and every 10 minutes, which also catches a rewind or a cut that removed items).
  async function refreshTranscripts(row, g, { full = false, threads } = {}) {
    for (const thread of threads ?? (await g.threads())) {
      const file = transcriptFile(row, thread.threadId);
      let keep = [];
      if (!full) {
        try {
          const cached = JSON.parse(await readFile(file, "utf8"));
          const open = cached.items.findIndex((item) => item.status && item.status !== "completed");
          keep = open === -1 ? cached.items : cached.items.slice(0, open);
        } catch {}
      }
      const fresh = await g.transcript(thread.threadId, {
        afterPosition: keep.length ? keep.at(-1).position : -1,
      });
      await atomic(file, {
        threadId: thread.threadId,
        items: [...keep, ...fresh.items],
        cachedAt: now(),
      });
    }
  }
  async function retain(row) {
    const g = await getGuest(row);
    let paused = false;
    try {
      await g.call("t3_plugin_run", {
        pluginId: "sandboxes",
        commandId: "prepare-stop",
        input: {},
        permission: "orchestration:operate",
      });
      paused = true;
    } catch {
      row.workSafe = false;
    }
    const threads = await g.threads();
    await refreshTranscripts(row, g, { full: true, threads });
    try {
      row.rehomed = await preserve(row, threads);
    } catch {
      row.rehomed = false;
    }
    try {
      row.workSafe =
        paused &&
        (await (
          await getDriver(row)
        ).exec(
          row.ref,
          `node -e ${quote(workspaceSafetyScript(row.workspace ?? DEFAULT_WORKSPACE))}`,
        )) === "safe";
    } catch {
      row.workSafe = false;
    }
    row.retainedAt = now();
    await save();
  }
  async function reconcile(row) {
    const d = await getDriver(row);
    const p = profile(row.profile);
    row.enforcedDeadline = d.capabilities.deadline;
    try {
      if (!row.ref) {
        const matches = (await d.list()).filter((x) => x.name === row.name);
        if (matches.length > 1) throw new Error("Duplicate provider resources require recovery");
        if (matches.length) row.ref = matches[0].ref;
        else if (row.desired !== "running") {
          // Never provisioned: nothing ran, so nothing bills.
          row.state = "deleted";
          row.sessions = [];
          await save();
          return;
        } else {
          if (row.createAttempted)
            throw new Error("Create outcome unknown; reconcile the provider before retrying");
          const priced = await validPrice(p, row, row.price);
          if (priced.error) {
            row.desired = "deleted";
            row.state = "deleted";
            row.sessions = [];
            row.error = `Create cancelled before provisioning: ${priced.error}`;
            await save();
            return;
          }
          if (priced.price) row.price = priced.price;
          row.createAttempted = true;
          // Decided once, at creation: sandboxes made before the driver could prepare
          // keep the checkout and worktree the bootstrap gave them.
          row.driverCheckout = d.capabilities.prepare === true;
          await save();
          const made = await d.create({
            name: row.name,
            requestId: row.id,
            ttl: state.policy.unattendedMinutes * 60,
            ...(row.choice ? { choice: row.choice } : {}),
            // Only drivers that work with sizes are sent one; others keep their own.
            ...(d.capabilities.resize
              ? { size: (({ cpus, memoryGb }) => ({ cpus, memoryGb }))(sizeOf(row)) }
              : {}),
            ...(row.driverCheckout
              ? {
                  environment: {
                    repository: row.repository,
                    ...(await environment(row)),
                  },
                }
              : {}),
          });
          if (!made.ref) throw new Error("Provider returned no resource id");
          row.ref = made.ref;
          await save();
        }
      }
      row.stage = "Inspecting resource";
      let observed;
      try {
        observed = await d.get(row.ref);
      } catch (cause) {
        const inventory = await d.list();
        if (inventory.some((item) => item.ref === row.ref)) throw cause;
        closeSession(row);
        row.state = "deleted";
        row.desired = "deleted";
        await save();
        return;
      }
      if (row.orphan && row.desired === "stopped") {
        if (observed.state === "running") await d.stop(row.ref);
        row.state = "stopped";
        row.stoppedAt ??= now();
        await save();
        return;
      }
      if (observed.state === "deleted") {
        closeSession(row);
        row.state = "deleted";
        row.desired = "deleted";
        await save();
        return;
      }
      if (observed.state === "stopped" && row.desired === "running" && !row.resumeRequested) {
        row.desired = "stopped";
        row.state = "stopped";
        row.stoppedAt ??= now();
        row.bootstrapped = false;
        row.error = "Provider stopped the sandbox; resume explicitly when ready.";
        if (row.sessions?.at(-1)) row.sessions.at(-1).end = Math.min(now(), row.deadline ?? now());
        await save();
        return;
      }
      // A start whose reply was lost: the resource runs, so bill it from the request,
      // whatever was asked since. A stopped resource means no pending start ran.
      if (observed.state === "running" && (row.startRequestedAt || row.resumeRequested))
        openSession(row);
      if (observed.state === "stopped" && row.startRequestedAt) {
        delete row.startRequestedAt;
        if (!row.resumeRequested) delete row.nextPrice;
      }
      if (observed.state === "stopped" && row.desired === "stopped") {
        closeSession(row, Math.min(now(), row.deadline ?? now()));
        row.state = "stopped";
        row.stoppedAt ??= now();
        await save();
        return;
      }
      if (["creating", "starting", "stopping"].includes(observed.state)) {
        row.state = observed.state === "creating" ? "starting" : observed.state;
        await save();
        return;
      }
      if (row.desired === "running") {
        row.stage = "Starting sandbox";
        if (observed.state === "stopped") {
          const priced = await validPrice(p, row, row.nextPrice);
          if (priced.error) {
            row.desired = "stopped";
            row.resumeRequested = false;
            row.state = "stopped";
            delete row.nextPrice;
            row.error = `Resume cancelled: ${priced.error}`;
            await save();
            return;
          }
          if (priced.price) row.nextPrice = priced.price;
          row.startRequestedAt = now();
          await save();
          await d.start(row.ref);
          openSession(row);
        }
        if (!row.bootstrapped) {
          row.state = "starting";
          await save();
          const key = (await secrets.get(`reporter-${row.id}`)) ?? randomBytes(32).toString("hex");
          await secrets.set(`reporter-${row.id}`, key);
          await d.exec(row.ref, "mkdir -p /home/user/t3-sandbox/plugin");
          await d.write(row.ref, "/home/user/t3-sandbox/plugin/plugin.mjs", source);
          let token;
          if (row.driverCheckout) {
            // The driver owns the checkout: one sandbox is one thread, so it works in the
            // repository itself on its own branch instead of a second worktree. The guest's
            // server does not need the checkout to start, so both happen at once.
            row.stage = "Preparing environment";
            await save();
            const booting = d.exec(
              row.ref,
              bootstrap({ ...row, reporterKey: key }, p, { cwd: "/home/user/t3-sandbox" }),
            );
            booting.catch(() => {});
            const prepared = await d.prepare(row.ref, {
              repository: row.repository,
              base: row.base,
              branch: `sandbox/${row.id.slice(0, 8)}`,
              ...(row.extraRepositories?.length ? { extra: row.extraRepositories } : {}),
              environment: { repository: row.repository, ...(await environment(row)) },
            });
            row.workspace = prepared.workspace;
            row.setup = prepared.setup;
            row.stage = "Bootstrapping T3";
            await save();
            token = await booting;
          } else {
            row.stage = "Bootstrapping T3";
            token = await d.exec(row.ref, bootstrap({ ...row, reporterKey: key }, p));
          }
          await secrets.set(`guest-${row.id}`, String(token).trim());
          row.url = p.url ? safeUrl(p.url.replaceAll("{id}", row.ref)) : await d.expose(row.ref);
          row.bootstrapped = true;
          await save();
        }
        if (row.desired !== "running") {
          await stop(row, d);
          return;
        }
        const g = await getGuest(row);
        row.stage = "Starting thread";
        if (!row.threadId) {
          if (!row.environmentId) {
            // Tell clients where the sandbox is before its thread exists: they connect while
            // the thread is being launched instead of after.
            try {
              const early = await g.activity();
              if (early.environmentId) {
                row.environmentId = early.environmentId;
                await save();
              }
            } catch {}
          }
          const projects = await g.call("t3_project_list", { limit: 100 });
          const workspaceRoot = row.workspace ?? DEFAULT_WORKSPACE;
          // The guest project carries the originating project's name: clients merge both
          // under one sidebar project by repository, and show this as its label.
          const project =
            projects.projects.find((x) => x.workspaceRoot === workspaceRoot) ??
            (await g.call("t3_project_create", {
              title: row.projectTitle ?? row.title,
              workspaceRoot,
            }));
          // The first message's files go to the sandbox's server first; the launch names them.
          const attachments = row.message ? await uploadAttachments(g, row.attachments ?? []) : [];
          const result = await g.call("t3_thread_launch", {
            projectId: project.id,
            title: row.autoTitle ? "New thread" : row.title,
            ...(row.autoTitle ? { generateTitle: true } : {}),
            ...(row.message ? { message: row.message } : {}),
            ...(attachments.length ? { attachments } : {}),
            ...(row.modelSelection ? { modelSelection: row.modelSelection } : {}),
            ...(row.runtimeMode ? { runtimeMode: row.runtimeMode } : {}),
            clientRequestId: row.id,
            workspaceStrategy: row.workspace
              ? { type: "root" }
              : { type: "worktree", baseRef: row.base, branch: `sandbox/${row.id.slice(0, 8)}` },
          });
          row.threadId = result.threadId;
          row.message = null;
          if (row.attachments?.length)
            await rm(dirname(row.attachments[0].path), { recursive: true, force: true });
          delete row.attachments;
          await save();
        }
        row.state = "running";
        row.error = null;
        await d.exec(row.ref, `mkdir -p /home/user/t3-sandbox/home/plugins/sandboxes`);
        await d.write(
          row.ref,
          "/home/user/t3-sandbox/home/plugins/sandboxes/status.json",
          JSON.stringify({
            state: row.state,
            detail: row.deadline
              ? "Provider stop deadline: " + new Date(row.deadline).toISOString()
              : "Dedicated sandbox environment",
          }),
        );
        let activity;
        try {
          activity = await g.activity();
        } catch {
          activity = null;
        }
        if (activity) {
          if (activity.environmentId) row.environmentId = activity.environmentId;
          if (activity.active) row.lastActivity = now();
          else row.lastActivity = Math.max(row.lastActivity, activity.lastActivity);
          if (activity.waiting) row.waitingSince ??= now();
          else row.waitingSince = null;
          row.activity = activity;
          row.lastThreadDeleted = activity.threads?.length === 0;
          if (now() - (row.transcriptAt ?? 0) >= 60000) {
            const full = now() - (row.transcriptFullAt ?? 0) >= 600000;
            row.transcriptAt = now();
            if (full) row.transcriptFullAt = now();
            try {
              await refreshTranscripts(row, await getGuest(row), { full });
            } catch {}
          }
        }
        const action = decide(row, activity, now(), effective(state.policy, row));
        if (action === "stopped") {
          row.desired = "stopped";
          row.stopReason = "policy";
          await save();
          await stop(row, d);
          return;
        }
        if (activity) {
          const until = deadline(row, activity, now(), effective(state.policy, row));
          if (
            !row.deadline ||
            until < row.deadline - 30000 ||
            row.deadline - now() < (until - now()) / 2
          ) {
            await d.setDeadline(row.ref, Math.ceil((until - now()) / 1000));
            row.deadline = until;
          }
        }
      } else if (row.desired === "stopped") {
        await stop(row, d);
        return;
      } else {
        if (observed.state !== "stopped") {
          row.desired = "stopped";
          await stop(row, d);
          row.desired = "deleted";
          await save();
        }
        if (!row.confirmDelete && !row.autoDeleteSafe)
          throw new Error("Explicit data-loss confirmation required");
        row.state = "deleting";
        await save();
        await d.remove(row.ref);
        row.state = "deleted";
        await secrets.remove(`guest-${row.id}`);
        await secrets.remove(`reporter-${row.id}`);
      }
      row.failures = 0;
      row.nextAttemptAt = null;
      await save();
    } catch (cause) {
      diagnostic(row.stage, cause);
      row.failures = (row.failures ?? 0) + 1;
      row.nextAttemptAt = now() + Math.min(900000, 30000 * 2 ** Math.min(row.failures - 1, 5));
      if (row.failures >= 5 && !row.threadId && row.desired === "running") row.desired = "stopped";
      row.error = `Could not complete ${row.stage ?? "provider operation"}. Check the profile and connectivity; provider data was retained.`;
      if (row.state !== "running") row.state = "error";
      await save();
    }
  }
  async function stop(row, d) {
    if (row.state === "stopped") {
      closeSession(row);
      return;
    }
    row.state = "stopping";
    await save();
    // A failed export keeps the machine until its provider lease expires.
    if (row.threadId || row.bootstrapped) await retain(row);
    await d.stop(row.ref);
    row.state = (await d.get(row.ref)).state;
    if (row.state !== "stopped") {
      await save();
      return;
    }
    row.stoppedAt = now();
    closeSession(row);
    row.bootstrapped = false;
    await save();
  }
  const api = {
    snapshot: () => structuredClone(state),
    /** A client is looking at one of the sandbox's threads: that counts as activity, so the
     * sandbox does not stop under someone reading it. Clients call this at most every few
     * minutes; it never starts a stopped sandbox. */
    touch: (environmentId) =>
      serial(async () => {
        const row = state.rows.find((r) => r.environmentId === environmentId && r.state === "running");
        if (!row) return false;
        row.lastActivity = Math.max(row.lastActivity ?? 0, now());
        await save();
        return true;
      }),
    /** The controller's copy of a sandbox thread (see refreshTranscripts), or null. */
    /** Read in pages that fit the plugin host's message limit: `cursor` is the first item's
     * index, and `next` the cursor of the following page (null on the last). Very long item
     * texts are shortened. */
    transcript: async (threadId, { cursor = 0, budget = 600 * 1024 } = {}) => {
      for (const row of state.rows) {
        if (row.state === "deleted") continue;
        let cached;
        try {
          cached = JSON.parse(await readFile(transcriptFile(row, threadId), "utf8"));
        } catch {
          continue;
        }
        const all = Array.isArray(cached.items) ? cached.items : [];
        const start = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
        const items = [];
        let used = 0;
        let index = start;
        for (; index < all.length; index++) {
          let item = all[index];
          if (typeof item?.text === "string" && item.text.length > 32768)
            item = { ...item, text: item.text.slice(0, 32768) + "\n… (shortened)" };
          const size = Buffer.byteLength(JSON.stringify(item));
          if (items.length > 0 && used + size > budget) break;
          items.push(item);
          used += size;
        }
        return {
          ...cached,
          items,
          next: index < all.length ? index : null,
          sandboxId: row.id,
          environmentId: row.environmentId ?? null,
          sandboxState: row.state,
        };
      }
      return null;
    },
    usage: () => usage(state.rows, state.profiles, now()),
    configure: (input) =>
      serial(async () => {
        const id = String(input.id ?? "");
        if (!/^[a-z][a-z0-9-]{0,30}$/.test(id)) throw new Error("Invalid profile id");
        if (state.rows.some((r) => r.profile === id && r.state !== "deleted"))
          throw new Error("Stop and remove resources before replacing a profile");
        if (!["boat", "docker", "external"].includes(input.driver))
          throw new Error("Invalid driver");
        if (input.driver !== "external" && (!input.image || typeof input.image !== "string"))
          throw new Error("Image or snapshot required");
        const pricing = input.pricing === "provider" ? "provider" : undefined;
        if (pricing && (input.driver !== "external" || !(input.endpoint || input.executable)))
          throw new Error("Provider quotes need an external driver endpoint or executable");
        const p = {
          id,
          driver: input.driver,
          image: input.image,
          environment: input.environment || undefined,
          url: input.url || undefined,
          controllerUrl: input.controllerUrl ? safeUrl(input.controllerUrl) : undefined,
          t3Command: input.t3Command || "t3",
          executable: input.executable || undefined,
          endpoint: input.endpoint ? safeUrl(input.endpoint) : undefined,
          rehomePath: input.rehomePath || undefined,
          hourlyRate: pricing ? 0 : Number(input.hourlyRate ?? 0),
          ...(pricing ? { pricing, choice: input.choice || undefined } : {}),
          capabilities: input.capabilities ?? { deadline: false, stopKeepsDisk: true },
        };
        if (!Number.isFinite(p.hourlyRate) || p.hourlyRate < 0)
          throw new Error("Invalid hourly rate");
        if (pricing) {
          const quote = await freshQuote(p, input.token);
          if (!quote) throw new Error(`Provider quote refused: ${p.quoteError.message}`);
          p.choice = quote.choice;
        }
        if (p.driver === "external" && p.executable && !input.capabilities) {
          // A local driver executable may say what it can do (prepare, resize, ...); one
          // that does not answer keeps the defaults.
          try {
            const declared = await drivers({ ...p, token: input.token }).describe();
            if (declared && typeof declared === "object")
              p.capabilities = { ...p.capabilities, ...declared };
          } catch {}
        }
        state.profiles = state.profiles.filter((x) => x.id !== id).concat(p);
        if (input.token) await secrets.set(`provider-${id}`, input.token);
        await save();
      }),
    /**
     * Adds a size, or changes one in place. With `previous` naming another size, that size is
     * renamed: sandboxes and the default follow it. Resolves with the rename, if any.
     */
    saveSize: (input) =>
      serial(async () => {
        const size = sizeEntry(input);
        const previous = typeof input.previous === "string" ? input.previous : size.id;
        const at = state.sizes.findIndex((existing) => existing.id === previous);
        if (previous !== size.id && state.sizes.some((existing) => existing.id === size.id))
          throw new Error(`A size named ${size.id} already exists`);
        if (at === -1) {
          const same = state.sizes.findIndex((existing) => existing.id === size.id);
          if (same === -1) state.sizes = [...state.sizes, size];
          else state.sizes = state.sizes.map((existing, i) => (i === same ? size : existing));
          await save();
          return null;
        }
        state.sizes = state.sizes.map((existing, i) => (i === at ? size : existing));
        if (previous === size.id) {
          await save();
          return null;
        }
        if (state.defaultSize === previous) state.defaultSize = size.id;
        for (const row of state.rows) if (row.size === previous) row.size = size.id;
        await save();
        return { from: previous, to: size.id };
      }),
    /** Puts the sizes in the given order; `order` names every size once. */
    reorderSizes: (order) =>
      serial(async () => {
        const ids = state.sizes.map((size) => size.id);
        if (
          !Array.isArray(order) ||
          order.length !== ids.length ||
          new Set(order).size !== ids.length ||
          !order.every((id) => ids.includes(id))
        )
          throw new Error("The sizes changed meanwhile; reopen the list and try again");
        state.sizes = order.map((id) => state.sizes.find((size) => size.id === id));
        await save();
      }),
    removeSize: (id) =>
      serial(async () => {
        if (id === state.defaultSize) throw new Error("Choose another default size first");
        if (state.rows.some((row) => row.state !== "deleted" && sizeOf(row).id === id))
          throw new Error("A sandbox still uses this size");
        state.sizes = state.sizes.filter((size) => size.id !== id);
        await save();
      }),
    setDefaultSize: (id) =>
      serial(async () => {
        if (!state.sizes.some((size) => size.id === id)) throw new Error("Unknown sandbox size");
        state.defaultSize = id;
        await save();
      }),
    /** What the driver is doing for a sandbox that is being prepared; null when it cannot say. */
    progress: async (id) => {
      const row = state.rows.find((r) => r.id === id);
      if (!row?.ref || !row.driverCheckout || row.state !== "starting" || row.workspace)
        return null;
      try {
        const live = await (await getDriver(row)).progress(row.ref);
        return live?.phase ? live : null;
      } catch {
        return null;
      }
    },
    /** Snapshot state of a repository's environment, for drivers that keep one. */
    environmentStatus: async (spec) => {
      const p = state.profiles[0];
      if (!p) return null;
      const d = drivers({ ...p, token: await secrets.get(`provider-${p.id}`) });
      return d.capabilities.prepare && d.environment ? d.environment(spec) : null;
    },
    setPolicy: (input) =>
      serial(async () => {
        state.policy = policy(input);
        await save();
      }),
    create: (input) =>
      serial(async () => {
        const id = input.requestId ?? randomUUID();
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid request id");
        const old = state.rows.find((r) => r.id === id);
        if (old) return old.id;
        const p = profile(input.profile);
        const count = state.rows.filter(
          (r) => r.desired === "running" && r.state !== "deleted",
        ).length;
        if (count >= state.policy.maxRunning) throw new Error("Running sandbox limit reached");
        const quote = p.pricing === "provider" ? await freshQuote(p) : null;
        if (p.pricing === "provider" && !quote)
          throw new Error(`Provider quote failed: ${p.quoteError.message}`);
        if (state.policy.monthlyBudget > 0) {
          if (!quote && !(p.hourlyRate > 0))
            throw new Error("Configure an hourly rate before using a budget");
          if (usage(state.rows, state.profiles, now()).monthCost >= state.policy.monthlyBudget)
            throw new Error("Monthly estimated budget reached");
        }
        // A chat started from an environment may have no repository at all.
        const remote = /^https:\/\/[^\s]+$|^git@[^\s]+:[^\s]+$/;
        const repositoryless = input.repository === null && input.sandboxEnvironment !== undefined;
        if (!repositoryless && (typeof input.repository !== "string" || !remote.test(input.repository)))
          throw new Error("Use a Git remote");
        if (!repositoryless && (typeof input.base !== "string" || !/^[a-f0-9]{40}$/.test(input.base)))
          throw new Error("Use the full pushed commit SHA");
        const extraRepositories = Array.isArray(input.extraRepositories)
          ? input.extraRepositories.slice(0, 9)
          : [];
        if (
          extraRepositories.some(
            (extra) => !remote.test(String(extra?.repository)) || !/^[a-f0-9]{40}$/.test(String(extra?.base)),
          )
        )
          throw new Error("Use a Git remote and full commit SHA for every repository");
        const row = {
          id,
          name: `t3-${state.owner.slice(0, 8)}-${p.id}-${id}`,
          profile: p.id,
          title: String(input.title ?? "Sandbox").slice(0, 150),
          size: [
            input.size,
            (await environment({ repository: input.repository, sandboxEnvironment: input.sandboxEnvironment }))
              .size,
            state.defaultSize,
          ].find(
            (id) => state.sizes.some((size) => size.id === id),
          ),
          ...(input.projectTitle ? { projectTitle: String(input.projectTitle).slice(0, 150) } : {}),
          ...(input.autoTitle === true ? { autoTitle: true } : {}),
          hourlyRate: p.hourlyRate,
          ...(quote ? { price: snapshot(quote) } : {}),
          ...(p.choice ? { choice: p.choice } : {}),
          repository: input.repository,
          base: input.base,
          ...(extraRepositories.length
            ? { extraRepositories: extraRepositories.map(({ repository, base }) => ({ repository, base })) }
            : {}),
          ...(typeof input.sandboxEnvironment === "string"
            ? { sandboxEnvironment: input.sandboxEnvironment.slice(0, 64) }
            : {}),
          message: input.message ?? null,
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          modelSelection: input.modelSelection ?? null,
          runtimeMode: input.runtimeMode ?? null,
          state: "starting",
          desired: "running",
          startedAt: now(),
          sessions: [{ start: now(), end: null }],
          lastActivity: now(),
          pinned: false,
        };
        state.rows.push(row);
        await save();
        return row.id;
      }),
    adopt: (input) =>
      serial(async () => {
        const row = state.rows.find((r) => r.id === input.id && r.orphan);
        if (!row) throw new Error("Unknown orphan");
        if (
          typeof input.repository !== "string" ||
          !/^https:\/\/[^\s]+$|^git@[^\s]+:[^\s]+$/.test(input.repository) ||
          !/^[a-f0-9]{40}$/.test(input.base)
        )
          throw new Error("Supply a Git remote and full pushed base SHA");
        row.repository = input.repository;
        row.base = input.base;
        row.orphan = false;
        row.title = input.title ?? "Adopted sandbox";
        row.desired = "stopped";
        await save();
      }),
    action: (id, action, input = {}) =>
      serial(async () => {
        const row = state.rows.find((r) => r.id === id);
        if (!row) throw new Error("Unknown sandbox");
        if (row.orphan && action === "running")
          throw new Error("Adopt the orphan with a repository and base before resuming.");
        if (action === "keep-awake") {
          if (!Number.isFinite(input.hours) || input.hours < 0 || input.hours > 24)
            throw new Error("Keep awake must be 0–24 hours");
          row.keepAwakeUntil = now() + input.hours * 3600000;
        } else if (action === "idle") {
          // Without a value (a host that shows this as a plain button) step to the next choice.
          const current = row.idleMinutes ?? state.policy.idleMinutes;
          const minutes =
            input.minutes === undefined || input.minutes === ""
              ? idleChoices[(idleChoices.indexOf(current) + 1) % idleChoices.length]
              : Number(input.minutes);
          if (!Number.isFinite(minutes) || minutes < 1 || minutes > 10080)
            throw new Error("Idle stop must be between 1 minute and 7 days");
          row.idleMinutes = minutes;
          row.lastActivity = now();
        } else if (action === "size") {
          const size = state.sizes.find((candidate) => candidate.id === input.size);
          if (!size) throw new Error("Unknown sandbox size");
          if (row.ref && row.state !== "deleted") {
            const d = await getDriver(row);
            if (!d.capabilities.resize || !d.resize)
              throw new Error(
                "This sandbox's provider cannot change the size of an existing sandbox",
              );
            await d.resize(row.ref, { cpus: size.cpus, memoryGb: size.memoryGb });
          }
          row.size = size.id;
        } else if (action === "pin") row.pinned = input.pinned === true;
        else if (action === "unarchive") {
          // Back in the sidebar, stopped; the archive and delete clocks start over.
          delete row.archivedAt;
          row.lastActivity = now();
        }
        else if (["running", "stopped", "deleted"].includes(action)) {
          if (action === "deleted" && input.confirm !== true)
            throw new Error("Confirm permanent loss of workspace and thread data");
          // Resume only acts on a stopped sandbox; one already running or starting is left alone.
          if (action === "running" && row.state === "deleted")
            throw new Error("Deleted sandboxes cannot be resumed.");
          // Every resume request is kept (newest 20) with what asked for it, so bursts of starts
          // can be traced to their source.
          if (action === "running" && row.archivedAt) {
            delete row.archivedAt;
            row.lastActivity = now();
          }
          if (action === "running")
            row.resumeLog = [
              ...(row.resumeLog ?? []),
              { at: now(), reason: String(input.reason ?? "unspecified").slice(0, 40), state: row.state },
            ].slice(-20);
          // A sandbox the policy just stopped is not started again by a client merely opening or
          // refreshing one of its threads; sending a message (reason "send") or an explicit
          // resume still does. This ended stop/start loops of up to 50 starts a day.
          if (
            action === "running" &&
            row.state === "stopped" &&
            row.stopReason === "policy" &&
            now() - (row.stoppedAt ?? 0) < 60000 &&
            !["send", "explicit"].includes(input.reason)
          ) {
            await save();
            return;
          }
          if (action === "running" && !(row.desired === "running" && row.state !== "stopped")) {
            if (
              state.rows.filter(
                (r) => r.id !== row.id && r.desired === "running" && r.state !== "deleted",
              ).length >= state.policy.maxRunning
            )
              throw new Error("Running sandbox limit reached");
            const p = profile(row.profile);
            // A refused request leaves any earlier accepted resume and its price untouched.
            const quote = p.pricing === "provider" ? await freshQuote(p) : null;
            if (p.pricing === "provider" && !quote)
              throw new Error(`Provider quote failed: ${p.quoteError.message}`);
            if (
              state.policy.monthlyBudget > 0 &&
              ((!quote && !(p.hourlyRate > 0)) ||
                usage(state.rows, state.profiles, now()).monthCost >= state.policy.monthlyBudget)
            )
              throw new Error("Monthly estimated budget reached or rate missing");
            if (quote) row.nextPrice = snapshot(quote);
            row.resumeRequested = true;
          }
          // A start already sent keeps its time and price until the worker sees
          // whether it ran; only a queued resume that never started is dropped.
          if (action !== "running") {
            row.stopReason = "user";
            row.resumeRequested = false;
            if (!row.startRequestedAt) delete row.nextPrice;
          }
          row.desired = action;
          row.failures = 0;
          row.nextAttemptAt = null;
          row.confirmDelete = input.confirm === true;
        } else throw new Error("Unknown action");
        await save();
      }),
    pair: (id) =>
      serial(async () => {
        const row = state.rows.find((r) => r.id === id);
        // Clients pair as soon as the guest's server is up, a moment before its thread exists.
        if (!row || !(row.state === "running" || (row.state === "starting" && row.bootstrapped)))
          throw new Error("Resume sandbox first");
        const result = JSON.parse(
          await (await getDriver(row)).exec(row.ref, pairingScript(profile(row.profile), row.url)),
        );
        return result.pairUrl;
      }),
    tick: async () => {
      if (closed) return;
      for (const p of state.profiles) {
        try {
          const d = drivers({ ...p, token: await secrets.get(`provider-${p.id}`) });
          for (const observed of await d.list()) {
            if (
              !observed.name?.startsWith(`t3-${state.owner.slice(0, 8)}-${p.id}-`) ||
              state.rows.some((r) => r.ref === observed.ref || r.name === observed.name)
            )
              continue;
            state.rows.push({
              id: randomUUID(),
              name: observed.name,
              ref: observed.ref,
              profile: p.id,
              title: "Orphaned sandbox",
              state: observed.state,
              desired: "stopped",
              orphan: true,
              pinned: true,
              startedAt: now(),
              lastActivity: now(),
            });
            await save();
          }
        } catch {}
      }
      const pending = [];
      for (const row of state.rows) {
        const idle = row.state === "stopped" && row.desired === "stopped" && !row.pinned;
        if (
          idle &&
          !row.archivedAt &&
          state.policy.archiveDays > 0 &&
          now() >= lastUse(row) + state.policy.archiveDays * 86400000
        ) {
          row.archivedAt = now();
          await save();
        }
        if (
          idle &&
          ((state.policy.deleteOnThreadDelete && row.lastThreadDeleted) ||
            (state.policy.deleteDays > 0 &&
              now() >= lastUse(row) + state.policy.deleteDays * 86400000))
        ) {
          // A driver that backs the workspace up before removing it loses nothing either.
          const backedUp = state.profiles.find((p) => p.id === row.profile)?.capabilities
            ?.backupOnRemove;
          if (row.retainedAt && (row.workSafe || row.rehomed || backedUp)) {
            row.desired = "deleted";
            row.autoDeleteSafe = true;
            await save();
          } else
            row.error =
              "Automatic deletion blocked: work has not been verified as retained or pushed.";
        }
        if (row.state === "deleted" || (row.state === "stopped" && row.desired === "stopped"))
          continue;
        if (row.nextAttemptAt > now()) continue;
        let worker = workers.get(row.id);
        if (!worker) {
          worker = reconcile(row).finally(() => workers.delete(row.id));
          workers.set(row.id, worker);
        }
        pending.push(worker);
      }
      // Preparing an environment can take minutes; one slow sandbox must not hold up
      // the others, so a tick moves on and the next one picks the worker up again.
      let timer;
      await Promise.race([
        Promise.all(pending),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 5000);
        }),
      ]);
      clearTimeout(timer);
    },
    close: async () => {
      await tail;
      await Promise.all(workers.values());
      await saveTail;
      if (noticeTimer) clearTimeout(noticeTimer);
      closed = true;
    },
  };
  return api;
}
