import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEnvironments } from "../src/environments.mjs";
import { launchOptions, resolveLaunch } from "../src/cloud.mjs";

const sha = (c) => c.repeat(40);
const github = {
  list: async () => [
    { name: "acme/web", defaultBranch: "main", private: true },
    { name: "acme/api", defaultBranch: "trunk", private: false },
    { name: "acme/docs", defaultBranch: "main", private: false },
  ],
  describe: async (name) => {
    const row = (await github.list()).find((r) => r.name.toLowerCase() === name.toLowerCase());
    if (!row) throw new Error("404");
    return row;
  },
  branches: async (name) => [(await github.describe(name)).defaultBranch, "feature/x"],
  head: async (name, branch) => {
    if (branch === "missing") throw new Error("404");
    return sha(name.endsWith("api") ? "b" : "a");
  },
};
const sizes = [
  { id: "low", cpus: 4, memoryGb: 16 },
  { id: "high", cpus: 16, memoryGb: 48 },
];

async function setup() {
  const environments = await createEnvironments(await mkdtemp(join(tmpdir(), "cloud-")));
  await environments.save({ name: "Web", repositories: "acme/web\nacme/api", size: "high" });
  return environments;
}

test("a chat without a project starts in the last environment, with its repositories", async () => {
  const environments = await setup();
  const options = async (picked = {}) =>
    (await launchOptions({ environments, github, sizes, defaultSize: "low", input: { picked } }))
      .options;
  const byName = (list) => Object.fromEntries(list.map((o) => [o.name, o]));

  let o = byName(await options());
  assert.equal(o.environment.value, "default");
  assert.equal(o.repositories.value, "");
  assert.equal(o.repositories.multiple, true);
  assert.equal(o.ref, undefined);
  assert.equal(o.size.value, "low");
  // Picking an environment fills in its repositories and size.
  const web = o.environment.choices.find((c) => c.value === "web");
  assert.deepEqual(web.sets, { repositories: "acme/web\nacme/api", size: "high" });
  assert.equal(web.removable, true);
  assert.equal(o.environment.choices[0].removable, undefined);

  await environments.remember("web");
  o = byName(await options());
  assert.equal(o.environment.value, "web");
  assert.equal(o.repositories.value, "acme/web\nacme/api");
  // Picked repositories are listed first; the branch is the first repository's.
  assert.deepEqual(o.repositories.choices.slice(0, 2).map((c) => c.value), ["acme/web", "acme/api"]);
  assert.equal(o.repositories.choices[0].description, "acme · private");
  assert.equal(o.ref.value, "main");
  assert.equal(o.size.value, "high");

  // The user's own picks win: fewer or other repositories, and none at all.
  o = byName(await options({ environment: "web", repositories: "acme/api\nacme/docs" }));
  assert.equal(o.repositories.value, "acme/api\nacme/docs");
  assert.deepEqual(o.ref.choices.map((c) => c.value), ["trunk", "feature/x"]);
  o = byName(await options({ environment: "web", repositories: "" }));
  assert.equal(o.repositories.value, "");
  assert.equal(o.ref, undefined);
});

test("a launch resolves each repository to a commit, the first on the picked branch", async () => {
  const environments = await setup();
  const launch = await resolveLaunch({
    environments,
    github,
    input: { environment: "web", repositories: "ACME/web\nacme/api", ref: "feature/x" },
  });
  assert.deepEqual(launch, {
    sandboxEnvironment: "web",
    repository: "https://github.com/acme/web.git",
    base: sha("a"),
    extraRepositories: [{ repository: "https://github.com/acme/api.git", base: sha("b") }],
    projectTitle: "web",
  });
  assert.equal(await environments.lastUsed(), "web");
  // No repository is a sandbox with an empty workspace; a missing branch falls back.
  assert.deepEqual(
    await resolveLaunch({ environments, github, input: { environment: "gone", repositories: "" } }),
    {
      sandboxEnvironment: "default",
      repository: null,
      base: null,
      extraRepositories: [],
      projectTitle: "No project",
    },
  );
  assert.equal(
    (
      await resolveLaunch({
        environments,
        github,
        input: { repositories: "acme/web", ref: "missing" },
      })
    ).base,
    sha("a"),
  );
  await assert.rejects(
    resolveLaunch({ environments, github, input: { repositories: "acme/nope" } }),
    /does not show/,
  );
  // An older client sends no picks: the caller starts from the project as before.
  assert.equal(await resolveLaunch({ environments, github, input: {} }), null);
});
