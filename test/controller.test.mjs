import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createController } from "../src/controller.mjs";
import { decide, defaults, deadline } from "../src/policy.mjs";
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "sandboxes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let time = 10000000;
  const storage = new Map();
  const resources = [];
  let creates = 0,
    stops = 0,
    removes = 0;
  let failExport = false,
    failCreate = false,
    failLaunch = false;
  const launches = new Map();
  const uploads = [];
  let failBootstrap = false,
    safeWork = false;
  let activity = { active: true, waiting: false, closed: false, lastActivity: time };
  const d = {
    capabilities: { deadline: true, stopKeepsDisk: true },
    list: async () => resources,
    create: async (spec) => {
      creates++;
      const x = { ref: "test", name: spec.name, state: "running" };
      resources.push(x);
      if (failCreate) throw new Error("Lost response");
      return x;
    },
    get: async () => {
      if (!resources[0]) throw new Error("missing");
      return resources[0];
    },
    start: async () => {
      resources[0].state = "running";
    },
    stop: async () => {
      stops++;
      resources[0].state = "stopped";
    },
    remove: async () => {
      removes++;
      resources[0].state = "deleted";
    },
    setDeadline: async () => {},
    write: async () => {},
    exec: async (_ref, script) => {
      if (failBootstrap) throw new Error("Bootstrap unavailable");
      return script.startsWith("node -e ") && safeWork ? "safe" : "token";
    },
    expose: async () => "https://example.test",
  };
  const g = {
    threads: async () => [{ threadId: "thread" }],
    transcript: async () => {
      if (failExport) throw new Error("offline");
      return { items: ["complete history"] };
    },
    call: async (name, input) => {
      if (name === "t3_thread_launch") {
        launches.set(input.clientRequestId, input);
        if (failLaunch) {
          failLaunch = false;
          throw new Error("Lost launch response");
        }
        return { threadId: "thread" };
      }
      if (name === "t3_attachment_prepare_upload")
        return { attachmentId: `pending-${input.upload.name}`, relativeUrl: "/upload" };
      return name === "t3_project_list" ? { projects: [] } : { id: "project" };
    },
    upload: async (location, bytes) => uploads.push([location, bytes.toString()]),
    activity: async () => activity,
  };
  const options = {
    directory,
    secrets: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
    },
    drivers: () => d,
    guest: () => g,
    source: "plugin",
    now: () => time,
  };
  let controller = await createController(options);
  t.after(() => controller.close());
  await controller.configure({ id: "test", driver: "boat", image: "test" });
  const spec = {
    profile: "test",
    repository: "https://example.test/repo",
    base: "a".repeat(40),
    requestId: "11111111-1111-1111-1111-111111111111",
  };
  return {
    directory,
    spec,
    get c() {
      return controller;
    },
    create: (input = {}) => controller.create({ ...spec, ...input }),
    launches,
    uploads,
    failBootstrap: () => {
      failBootstrap = true;
    },
    safeWork: () => {
      safeWork = true;
    },
    failLaunch: () => {
      failLaunch = true;
    },
    tick: () => controller.tick(),
    row: () => controller.snapshot().rows[0],
    counts: () => ({ creates, stops, removes }),
    deleteOutside: () => resources.splice(0, 1),
    reporterKey: () => storage.get(`reporter-${controller.snapshot().rows[0].id}`),
    setActivity: (x) => {
      activity = x;
    },
    advance: (ms) => {
      time += ms;
    },
    failExport: () => {
      failExport = true;
    },
    failCreate: () => {
      failCreate = true;
    },
    restart: async () => {
      await controller.close();
      controller = await createController(options);
    },
  };
}
test("idempotent provisioning survives an uncertain reply and controller restart", async (t) => {
  const f = await fixture(t);
  f.failCreate();
  const id = await f.create();
  await f.tick();
  assert.equal(f.counts().creates, 1);
  await f.restart();
  assert.equal(await f.create(), id);
  f.advance(30000);
  await f.tick();
  assert.equal(f.row().state, "running");
  assert.equal(f.counts().creates, 1);
});
test("a first message's attachments reach the sandbox before its thread starts", async (t) => {
  const f = await fixture(t);
  const staged = join(await mkdtemp(join(tmpdir(), "staged-")), "request");
  await mkdir(staged);
  await writeFile(join(staged, "0"), "hello");
  const file = { type: "file", name: "trace.har", mimeType: "application/json", sizeBytes: 5 };
  const id = await f.create({
    message: "look at this",
    attachments: [{ ...file, path: join(staged, "0") }],
  });
  await f.tick();
  assert.deepEqual(f.uploads, [["/upload", "hello"]]);
  assert.deepEqual(f.launches.get(id).attachments, [{ ...file, id: "pending-trace.har" }]);
  assert.equal(f.row().attachments, undefined);
  await assert.rejects(readFile(join(staged, "0")), /ENOENT/);
});
test("idle stop exports transcript, resume keeps identity, explicit deletion requires consent", async (t) => {
  const f = await fixture(t);
  const id = await f.create();
  await f.tick();
  f.setActivity({ active: false, waiting: false, lastActivity: 0 });
  f.advance(61 * 60000);
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.equal(f.counts().stops, 1);
  assert.ok(f.row().retainedAt);
  await assert.rejects(f.c.action(id, "deleted"));
  // Opening a thread right after the policy stopped its sandbox does not start it again...
  await f.c.action(id, "running", { reason: "open" });
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.deepEqual(f.row().resumeLog.map((entry) => entry.reason), ["open"]);
  // ...but sending a message (or an explicit resume) does.
  await f.c.action(id, "running", { reason: "send" });
  await f.tick();
  assert.equal(f.row().state, "running");
  assert.equal(f.counts().creates, 1);
  await f.c.action(id, "deleted", { confirm: true });
  await f.tick();
  assert.equal(f.row().state, "deleted");
  assert.equal(f.counts().removes, 1);
});
test("failed retention never calls provider stop or delete", async (t) => {
  const f = await fixture(t);
  const id = await f.create();
  await f.tick();
  f.failExport();
  await f.c.action(id, "stopped");
  await f.tick();
  assert.equal(f.counts().stops, 0);
  assert.equal(f.counts().removes, 0);
  assert.ok(f.row().error);
});
test("a running background task wins over another thread waiting for approval", () => {
  const row = { desired: "running", startedAt: 0, lastActivity: 0, waitingSince: 0 };
  assert.equal(decide(row, { active: true, waiting: true }, 61 * 60000, defaults), "running");
});
test("hard lifetime caps keep awake and unknown activity", () => {
  const row = { desired: "running", startedAt: 0, lastActivity: 0, keepAwakeUntil: 999999999 };
  assert.equal(decide(row, null, 721 * 60000, defaults), "stopped");
  assert.equal(deadline(row, { active: true }, 0, defaults), 720 * 60000);
});
test("invalid existing ledger fails closed", async (t) => {
  const f = await fixture(t);
  await f.c.close();
  await writeFile(join(f.directory, "ledger.json"), "{broken");
  await assert.rejects(f.restart());
});

test("pin prevents clean stopped sandbox expiry and unpin permits safe deletion", async (t) => {
  const f = await fixture(t);
  const id = await f.create();
  await f.tick();
  await f.c.action(id, "stopped");
  await f.tick();
  await f.c.action(id, "pin", { pinned: true });
  f.advance(15 * 86400000);
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.equal(f.counts().removes, 0);
  await f.c.action(id, "pin", { pinned: false });
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.equal(f.counts().removes, 0);
  assert.match(f.row().error, /deletion blocked/);
});
test("an unused sandbox is archived after 3 days, restorable, and deleted after 14 once backed up", async (t) => {
  const f = await fixture(t);
  await f.c.configure({
    id: "test",
    driver: "boat",
    image: "test",
    capabilities: { deadline: true, stopKeepsDisk: true, backupOnRemove: true },
  });
  const id = await f.create();
  await f.tick();
  await f.c.action(id, "stopped");
  await f.tick();
  f.advance(2 * 86400000);
  await f.tick();
  assert.equal(f.row().archivedAt, undefined);
  f.advance(1 * 86400000 + 1000);
  await f.tick();
  assert.ok(f.row().archivedAt);
  // Restoring puts it back and starts both clocks over.
  await f.c.action(id, "unarchive");
  assert.equal(f.row().archivedAt, undefined);
  f.advance(13 * 86400000);
  await f.tick();
  assert.ok(f.row().archivedAt);
  assert.equal(f.counts().removes, 0);
  // Resuming an archived sandbox takes it out of the archive too.
  await f.c.action(id, "running", { reason: "explicit" });
  assert.equal(f.row().archivedAt, undefined);
  await f.tick();
  await f.c.action(id, "stopped");
  await f.tick();
  // Unpushed work (workSafe false) is still deleted: the driver backs it up first.
  f.advance(14 * 86400000 + 1000);
  await f.tick();
  await f.tick();
  assert.equal(f.counts().removes, 1);
  assert.equal(f.row().state, "deleted");
});
test("a saved transcript is read in pages under the host's message limit", async (t) => {
  const f = await fixture(t);
  const id = await f.create();
  await f.tick();
  const row = f.c.snapshot().rows.find((r) => r.id === id);
  const items = Array.from({ length: 30 }, (_, position) => ({
    position,
    itemId: `i${position}`,
    type: "message",
    text: "x".repeat(100000),
    updatedAt: "2026-12-07T00:00:00.000Z",
  }));
  const { threadFileKey } = await import("../src/io.mjs");
  const dir = join(f.directory, "transcripts", row.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${threadFileKey("thread")}.json`), JSON.stringify({ items }));
  let cursor = 0;
  const seen = [];
  while (cursor !== null) {
    const page = await f.c.transcript("thread", { cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 900 * 1024);
    seen.push(...page.items.map((item) => item.position));
    cursor = page.next;
  }
  assert.deepEqual(seen, items.map((item) => item.position));
});
test("limits count persisted provisioning requests and prevent simultaneous over-allocation", async (t) => {
  const f = await fixture(t);
  await f.c.setPolicy({ maxRunning: 1 });
  await f.create();
  await assert.rejects(
    f.c.create({ ...f.spec, requestId: "22222222-2222-2222-2222-222222222222" }),
    /limit/,
  );
  assert.equal(f.c.snapshot().rows.length, 1);
});

test("a quick resume keeps the reporter and optional Rehome credential valid for the existing process", async (t) => {
  const f = await fixture(t);
  const id = await f.create();
  await f.tick();
  const key = f.reporterKey();
  await f.c.action(id, "stopped");
  await f.tick();
  await f.c.action(id, "running");
  await f.tick();
  assert.equal(f.reporterKey(), key);
});

test("a provider resource deleted externally is recorded as deleted without creating a replacement", async (t) => {
  const f = await fixture(t);
  await f.create();
  await f.tick();
  f.deleteOutside();
  await f.tick();
  assert.equal(f.row().state, "deleted");
  assert.equal(f.counts().creates, 1);
});

test("a durable first send survives a lost guest reply and a controller restart", async (t) => {
  const f = await fixture(t);
  f.failLaunch();
  await f.create({
    message: "Implement this",
    modelSelection: { instanceId: "codex", model: "test" },
    runtimeMode: "full-access",
  });
  await f.tick();
  assert.equal(f.row().state, "error");
  await f.restart();
  f.advance(30000);
  await f.tick();
  assert.equal(f.row().state, "running");
  assert.equal(f.launches.size, 1);
  const launch = f.launches.get(f.spec.requestId);
  assert.equal(launch.message, "Implement this");
  assert.equal(launch.runtimeMode, "full-access");
  assert.equal(launch.workspaceStrategy.type, "worktree");
  assert.equal(launch.workspaceStrategy.baseRef, f.spec.base);
});
test("deleting the last thread stops the sandbox and applies the same safe-delete guard", async (t) => {
  const f = await fixture(t);
  await f.create();
  await f.tick();
  f.setActivity({ active: false, waiting: false, closed: true, lastActivity: 0, threads: [] });
  await f.tick();
  assert.equal(f.row().state, "stopped");
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.match(f.row().error, /deletion blocked/);
});

test("provisioning backs off and stops after five failed attempts", async (t) => {
  const f = await fixture(t);
  f.failBootstrap();
  await f.create();
  for (let attempt = 0; attempt < 5; attempt++) {
    await f.tick();
    const failures = f.row().failures;
    await f.tick();
    assert.equal(f.row().failures, failures);
    f.advance(900000);
  }
  assert.equal(f.row().desired, "stopped");
  f.advance(900000);
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.equal(f.counts().creates, 1);
  assert.equal(f.counts().stops, 1);
});
test("last-thread deletion respects pin and deletes only after verified retention", async (t) => {
  const f = await fixture(t);
  f.safeWork();
  const id = await f.create();
  await f.tick();
  await f.c.action(id, "pin", { pinned: true });
  f.setActivity({ active: false, waiting: false, closed: true, lastActivity: 0, threads: [] });
  await f.tick();
  await f.tick();
  assert.equal(f.row().state, "stopped");
  assert.equal(f.counts().removes, 0);
  await f.c.action(id, "pin", { pinned: false });
  await f.tick();
  assert.equal(f.row().state, "deleted");
  assert.equal(f.counts().removes, 1);
});
