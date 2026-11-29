import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createController } from "../src/controller.mjs";
import { createEnvironments } from "../src/environments.mjs";
import { sizeChoices, sizeEntry } from "../src/sizes.mjs";

async function controllerIn(t) {
  const directory = await mkdtemp(join(tmpdir(), "sandbox-sizes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secrets = { get: async () => null, set: async () => {}, remove: async () => {} };
  return { directory, controller: await createController({ directory, secrets, source: "test" }) };
}
const ids = (controller) => controller.snapshot().sizes.map((size) => size.id);

test("the picker's form and the settings page both name the memory", () => {
  assert.equal(sizeEntry({ id: "x", cpus: 2, "memory-gb": 8 }).memoryGb, 8);
  assert.equal(sizeEntry({ id: "x", cpus: 2, memoryGb: 4 }).memoryGb, 4);
});

test("an edited size keeps its place", async (t) => {
  const { controller } = await controllerIn(t);
  await controller.saveSize({ id: "low", cpus: 2, memoryGb: 8 });
  assert.deepEqual(ids(controller), ["low", "medium", "high"]);
  assert.equal(controller.snapshot().sizes[0].cpus, 2);
});

test("a renamed size keeps its place, the default and its projects", async (t) => {
  const { controller, directory } = await controllerIn(t);
  const environments = await createEnvironments(directory);
  await environments.set("https://example.com/a/b.git", { size: "low" });
  const renamed = await controller.saveSize({ id: "small", cpus: 4, memoryGb: 16, previous: "low" });
  assert.deepEqual(renamed, { from: "low", to: "small" });
  await environments.renameSize(renamed.from, renamed.to);
  assert.deepEqual(ids(controller), ["small", "medium", "high"]);
  assert.equal(controller.snapshot().defaultSize, "small");
  assert.equal((await environments.get("https://example.com/a/b.git")).size, "small");
  await assert.rejects(controller.saveSize({ id: "high", cpus: 1, memoryGb: 1, previous: "small" }));
});

test("sizes take the order the user dragged them into", async (t) => {
  const { controller } = await controllerIn(t);
  await controller.reorderSizes(["high", "low", "medium"]);
  assert.deepEqual(ids(controller), ["high", "low", "medium"]);
  await assert.rejects(controller.reorderSizes(["high", "low"]));
  await assert.rejects(controller.reorderSizes(["high", "low", "low"]));
});

test("the picker offers edit, remove and reorder", () => {
  const list = sizeChoices([{ id: "low", cpus: 4, memoryGb: 16 }]);
  assert.deepEqual(list.choices[0].edit, { id: "low", cpus: 4, "memory-gb": 16 });
  assert.equal(list.choices[0].removable, true);
  assert.equal(list.create.remove, "size-delete");
  assert.equal(list.create.reorder, "size-order");
});
