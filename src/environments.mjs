import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomic } from "./io.mjs";

/** `https://github.com/Owner/Repo.git` and `git@github.com:owner/repo` name the same repository. */
export function repositoryKey(remote) {
  return String(remote)
    .trim()
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(":", "/")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/** `owner/repo` of a GitHub remote or name, as written; null for anything else. */
export function repositoryName(value) {
  const match = String(value)
    .trim()
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .match(/^(?:(?:https:\/\/|git@)github\.com[/:])?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  return match && ![".", ".."].includes(match[2]) ? `${match[1]}/${match[2]}` : null;
}

export const DEFAULT_ENVIRONMENT = "default";
const fields = ["setup", "start", "env", "size"];
const blank = Object.freeze({ setup: "", start: "", env: "", size: "" });
const defaultEnvironment = () => ({
  id: DEFAULT_ENVIRONMENT,
  name: "Default",
  repositories: [],
  ...blank,
});

/** A short id for a name, unique among `taken`. */
function idFor(name, taken) {
  const base =
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "environment";
  let id = /^[a-z]/.test(base) ? base : `env-${base}`;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

function repositoriesOf(input) {
  const raw = Array.isArray(input) ? input : String(input ?? "").split(/[\n,\s]+/);
  const names = [];
  for (const entry of raw.map((value) => String(value).trim()).filter(Boolean)) {
    const name = repositoryName(entry);
    if (!name) throw new Error(`Not a GitHub repository: ${entry.slice(0, 80)}`);
    if (!names.some((known) => known.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  if (names.length > 10) throw new Error("An environment holds at most 10 repositories");
  return names;
}

function checkVariables(env) {
  for (const line of env.split("\n")) {
    const entry = line.trim();
    if (entry && !entry.startsWith("#") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(entry))
      throw new Error("Environment variables are one KEY=VALUE per line");
  }
}

/**
 * Named environments a sandbox starts in, as in Claude Code's and Codex's cloud: the
 * repositories a new chat starts with, a setup script (run once, then snapshotted by drivers
 * that can), a start script (run on every sandbox start), extra environment variables and a
 * size. "Default" always exists and starts empty. Kept in the plugin's private data directory
 * and read on every use, so the file can also be edited by hand.
 *
 * Earlier versions kept one environment per repository; such a file is read as one named
 * environment per repository. `canonical` turns a lowercased `owner/repo` into the name as
 * GitHub writes it, for those.
 */
export async function createEnvironments(directory, { canonical = async (name) => name } = {}) {
  const file = join(directory, "environments.json");
  const load = async () => {
    let stored;
    try {
      stored = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      stored = { version: 2, environments: [] };
    }
    if (stored.version !== 2) {
      const environments = [];
      for (const [key, value] of Object.entries(stored)) {
        const name = repositoryName(key.replace(/^github\.com\//, ""));
        if (!name) continue;
        const repository = await canonical(name).catch(() => name);
        environments.push({
          id: idFor(repository.split("/")[1], environments.map((e) => e.id).concat("default")),
          name: repository.split("/")[1],
          repositories: [repository],
          ...blank,
          ...Object.fromEntries(fields.map((field) => [field, String(value?.[field] ?? "")])),
        });
      }
      stored = { version: 2, environments };
      await atomic(file, stored);
    }
    const environments = stored.environments.filter((e) => e && typeof e.id === "string");
    if (!environments.some((e) => e.id === DEFAULT_ENVIRONMENT))
      environments.unshift(defaultEnvironment());
    return environments.map((e) => ({ ...blank, repositories: [], ...e }));
  };
  const write = (environments) => atomic(file, { version: 2, environments });
  const find = async (id) => (await load()).find((e) => e.id === id) ?? null;
  /** The first environment that names this repository, else Default. */
  const forRepository = async (remote) => {
    const all = await load();
    const key = repositoryKey(remote);
    return (
      all.find((e) => e.repositories.some((name) => `github.com/${name.toLowerCase()}` === key)) ??
      all.find((e) => e.id === DEFAULT_ENVIRONMENT)
    );
  };
  const lastFile = join(directory, "last-environment.json");
  return {
    list: load,
    find,
    forRepository,
    /** The environment the last chat without a project started in, for the next one. */
    async lastUsed() {
      try {
        return JSON.parse(await readFile(lastFile, "utf8")).id ?? null;
      } catch {
        return null;
      }
    },
    remember: (id) => atomic(lastFile, { id }),
    /** What a sandbox row runs in: the environment it was started with, or for rows from before
     * named environments, the one of its repository. */
    async forRow(row) {
      return (
        (row.sandboxEnvironment && (await find(row.sandboxEnvironment))) ||
        (row.repository ? await forRepository(row.repository) : await find(DEFAULT_ENVIRONMENT))
      );
    },
    /** Adds an environment, or with `previous` changes that one in place. Returns its id. */
    async save(input) {
      const all = await load();
      const previous = input.previous ? all.find((e) => e.id === input.previous) : null;
      if (input.previous && !previous) throw new Error("That environment no longer exists");
      const name = String(input.name ?? previous?.name ?? "")
        .trim()
        .slice(0, 60);
      if (!name) throw new Error("Give the environment a name");
      if (all.some((e) => e !== previous && e.name.toLowerCase() === name.toLowerCase()))
        throw new Error(`An environment named ${name} already exists`);
      const value = {
        id:
          previous?.id ??
          idFor(
            name,
            all.map((e) => e.id),
          ),
        name,
        repositories:
          input.repositories === undefined
            ? (previous?.repositories ?? [])
            : repositoriesOf(input.repositories),
        ...Object.fromEntries(
          fields.map((field) => [
            field,
            String(input[field] ?? previous?.[field] ?? "").replaceAll("\r\n", "\n"),
          ]),
        ),
      };
      if (value.size === "default") value.size = "";
      checkVariables(value.env);
      await write(previous ? all.map((e) => (e === previous ? value : e)) : [...all, value]);
      return value.id;
    },
    async remove(id) {
      if (id === DEFAULT_ENVIRONMENT) throw new Error("The Default environment cannot be removed");
      const all = await load();
      if (!all.some((e) => e.id === id)) throw new Error("That environment no longer exists");
      await write(all.filter((e) => e.id !== id));
    },
    /** Puts the environments in this order; every one must be named once. */
    async reorder(order) {
      const all = await load();
      if (
        !Array.isArray(order) ||
        order.length !== all.length ||
        new Set(order).size !== all.length ||
        !order.every((id) => all.some((e) => e.id === id))
      )
        throw new Error("Name every environment once to reorder them");
      await write(order.map((id) => all.find((e) => e.id === id)));
    },
    /** A renamed size keeps the environments that picked it. */
    async renameSize(from, to) {
      const all = await load();
      let changed = false;
      for (const value of all)
        if (value.size === from) {
          value.size = to;
          changed = true;
        }
      if (changed) await write(all);
    },
  };
}
