import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEnvironments, repositoryKey } from "../src/environments.mjs";
import { autoLaunch } from "../src/launch.mjs";
import { policy } from "../src/policy.mjs";

test("named environments: Default always, repositories by name, scripts and variables", async () => {
  assert.equal(repositoryKey("https://github.com/Owner/Repo.git"), "github.com/owner/repo");
  assert.equal(repositoryKey("git@github.com:owner/repo"), "github.com/owner/repo");
  const directory = await mkdtemp(join(tmpdir(), "environments-"));
  const environments = await createEnvironments(directory);
  assert.deepEqual(
    (await environments.list()).map((e) => [e.id, e.name, e.repositories]),
    [["default", "Default", []]],
  );
  const id = await environments.save({
    name: "Web app",
    repositories: "acme/web\nhttps://github.com/acme/api.git\nacme/WEB",
    setup: "pnpm install\r\npnpm build",
    env: "# comment\nTOKEN=a=b\n",
    size: "default",
  });
  assert.equal(id, "web-app");
  const reopened = await createEnvironments(directory);
  const saved = await reopened.find("web-app");
  assert.deepEqual(saved.repositories, ["acme/web", "acme/api"]);
  assert.equal(saved.setup, "pnpm install\npnpm build");
  assert.equal(saved.size, "");
  assert.equal((await reopened.forRepository("git@github.com:ACME/api.git")).id, "web-app");
  assert.equal((await reopened.forRepository("https://github.com/acme/other")).id, "default");
  assert.equal((await reopened.forRow({ sandboxEnvironment: "web-app" })).name, "Web app");
  assert.equal((await reopened.forRow({ repository: null })).id, "default");
  // Editing keeps the id and the place; names stay unique.
  await reopened.save({ previous: "web-app", name: "Web", start: "pnpm dev" });
  assert.deepEqual((await reopened.find("web-app")).repositories, ["acme/web", "acme/api"]);
  await assert.rejects(reopened.save({ name: "web" }), /already exists/);
  await assert.rejects(reopened.save({ name: "x", env: "not a variable" }), /KEY=VALUE/);
  await assert.rejects(reopened.save({ name: "x", repositories: "not a repo!" }), /GitHub/);
  await assert.rejects(reopened.remove("default"), /cannot be removed/);
  await reopened.reorder(["web-app", "default"]);
  assert.deepEqual((await reopened.list()).map((e) => e.id), ["web-app", "default"]);
  await reopened.remove("web-app");
  assert.deepEqual((await reopened.list()).map((e) => e.id), ["default"]);
  assert.equal((await stat(join(directory, "environments.json"))).mode & 0o777, 0o600);
  assert.equal(await reopened.lastUsed(), null);
  await reopened.remember("default");
  assert.equal(await reopened.lastUsed(), "default");
});

test("environments from before names become one per repository, named as GitHub writes it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "environments-"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(directory, "environments.json"),
    JSON.stringify({
      "github.com/acme/webapp": { setup: "make", start: "", env: "A=1", size: "high" },
    }),
  );
  const environments = await createEnvironments(directory, {
    canonical: async (name) => (name === "acme/webapp" ? "Acme/WebApp" : name),
  });
  const [first, second] = await environments.list();
  assert.equal(first.id, "default");
  assert.deepEqual(
    [second.id, second.name, second.repositories, second.setup, second.env, second.size],
    ["webapp", "WebApp", ["Acme/WebApp"], "make", "A=1", "high"],
  );
  assert.ok((await readFile(join(directory, "environments.json"), "utf8")).includes('"version":2'));
});

test("auto launch declines when switched off and refuses to fall back silently when on", async () => {
  const controller = (autoSandbox, profiles = [{ id: "p" }]) => ({
    snapshot: () => ({ policy: policy({ autoSandbox }), profiles, rows: [] }),
    create: () => assert.fail("must not create"),
  });
  const input = { requestId: "00000000-0000-4000-8000-000000000001", message: "hello" };
  assert.equal(await autoLaunch(controller(false), input), null);
  assert.equal(await autoLaunch(controller(true, []), input), null);
  await assert.rejects(
    autoLaunch(controller(true), { ...input, hasAttachments: true }),
    /cannot start from the context/,
  );
  await assert.rejects(
    autoLaunch(controller(true), { ...input, attachments: [{ type: "file", name: "a" }] }),
    /could not be read/,
  );
  await assert.rejects(autoLaunch(controller(true), { ...input, message: " " }), /first message/);
  await assert.rejects(
    autoLaunch(controller(true), { ...input, projectDirectory: "/nonexistent-project" }),
    /Git project/,
  );
  assert.throws(() => policy({ autoSandbox: 1 }));
});

test("a settled sandbox stops after the same idle window as any other", async () => {
  const { decide } = await import("../src/policy.mjs");
  const p = policy({ idleMinutes: 60 });
  const minute = 60000;
  const row = { desired: "running", startedAt: 100 * minute, lastActivity: 100 * minute };
  const settled = { closed: true, active: false, waiting: false, threads: [{ threadId: "t" }] };
  assert.equal(decide(row, settled, 102 * minute, p), "running");
  assert.equal(decide(row, settled, 159 * minute, p), "running");
  assert.equal(decide(row, settled, 160 * minute, p), "stopped");
  // deleting the last thread is not a pause to look around
  assert.equal(decide(row, { ...settled, threads: [] }, 100 * minute, p), "stopped");
});

test("a sandbox can have its own idle window, and says when it will stop", async () => {
  const { decide, effective, outlook } = await import("../src/policy.mjs");
  const minute = 60000;
  const p = policy({ idleMinutes: 10, continuousMinutes: 720 });
  const row = {
    desired: "running",
    state: "running",
    startedAt: 0,
    lastActivity: 0,
    idleMinutes: 1440,
  };
  const idle = { active: false, waiting: false, closed: false, lastActivity: 0, threads: [{}] };
  const mine = effective(p, row);
  assert.equal(mine.idleMinutes, 1440);
  // a day-long idle window is not cut short by the default lifetime
  assert.equal(decide(row, idle, 13 * 60 * minute, mine), "running");
  assert.equal(decide(row, idle, 24 * 60 * minute, mine), "stopped");
  assert.deepEqual(outlook({ ...row, activity: idle }, 60 * minute, mine), {
    reason: "idle",
    at: 1440 * minute,
  });
  assert.equal(outlook({ ...row, activity: { ...idle, active: true } }, minute, mine), null);
});

test("a long thread id still gets a file name the filesystem accepts", async () => {
  const { threadFileKey } = await import("../src/io.mjs");
  const short = "mcp:3a822ea1-d1bf-46a5-9187-2217a5279701";
  assert.equal(threadFileKey(short), Buffer.from(short).toString("hex"));
  const long = `thread:delegated-task:${"command%3Amcp%3A2d77f396-858e-451c-8c5e-c57ea8b8ec69%3Adelegate-task%3A".repeat(2)}`;
  const key = threadFileKey(long);
  assert.match(key, /^sha256-[a-f0-9]{64}$/);
  assert.ok(`${key}.json.${"x".repeat(36)}`.length < 255);
  assert.notEqual(key, threadFileKey(long + "b"));
});

test("sizes ship as low, medium and high, and reject nonsense", async () => {
  const { defaultSizes, sizeEntry, sizeLabel } = await import("../src/sizes.mjs");
  assert.deepEqual(
    defaultSizes.map((size) => [size.id, size.cpus, size.memoryGb]),
    [
      ["low", 4, 16],
      ["medium", 8, 32],
      ["high", 16, 48],
    ],
  );
  assert.deepEqual(sizeEntry({ id: " XL ", cpus: "24", memoryGb: "64" }), {
    id: "xl",
    cpus: 24,
    memoryGb: 64,
  });
  assert.equal(sizeLabel(defaultSizes[0]), "Low · 4 cores · 16 GB");
  assert.throws(() => sizeEntry({ id: "big one", cpus: 4, memoryGb: 16 }));
  assert.throws(() => sizeEntry({ id: "x", cpus: 0, memoryGb: 16 }));
});
