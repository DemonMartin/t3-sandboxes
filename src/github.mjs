import { command } from "./io.mjs";

const REPOSITORY_TTL = 5 * 60 * 1000;
const BRANCH_TTL = 60 * 1000;
const LIMIT = 200;

/**
 * The repositories and branches a new chat can start from, read from GitHub with the `gh` CLI
 * of the machine running the plugin (its login or GH_TOKEN). Nothing is cloned here: a sandbox
 * clones what it is given. Answers are kept for a few minutes so pickers open at once.
 */
export function createGitHub({ run = (args) => command("gh", args, { timeout: 30000 }) } = {}) {
  let repositories = null;
  const branches = new Map();
  // One compact JSON object per line, across all pages (`--slurp` needs a newer gh).
  const api = async (path, fields) =>
    (await run(["api", "--paginate", path, "--jq", `.[] | {${fields}}`]))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const list = async () => {
    if (repositories && Date.now() - repositories.at < REPOSITORY_TTL) return repositories.value;
    const pending =
      repositories?.pending ??
      api(
        "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
        "full_name, default_branch, private, archived, description",
      )
        .then((rows) =>
          rows
            .filter((row) => !row.archived)
            .slice(0, LIMIT)
            .map((row) => ({
              name: row.full_name,
              defaultBranch: row.default_branch || "main",
              private: row.private === true,
              description: String(row.description ?? "").slice(0, 120),
            })),
        )
        .then((value) => {
          repositories = { at: Date.now(), value };
          return value;
        })
        .catch((error) => {
          if (repositories) repositories.pending = undefined;
          throw error;
        });
    repositories = { ...(repositories ?? { at: 0, value: [] }), pending };
    // A stale list answers while a fresh one is read.
    return repositories.value.length ? repositories.value : pending;
  };
  /** One repository as GitHub names it, also when it is not in the user's own list. */
  const describe = async (name) => {
    const known = (await list().catch(() => [])).find(
      (row) => row.name.toLowerCase() === String(name).toLowerCase(),
    );
    if (known) return known;
    const row = JSON.parse(await run(["api", `repos/${name}`]));
    return {
      name: row.full_name,
      defaultBranch: row.default_branch || "main",
      private: row.private === true,
      description: String(row.description ?? "").slice(0, 120),
    };
  };
  return {
    list,
    describe,
    /** Branch names, the default branch first. */
    async branches(name) {
      const cached = branches.get(name.toLowerCase());
      if (cached && Date.now() - cached.at < BRANCH_TTL) return cached.value;
      const [repository, rows] = await Promise.all([
        describe(name),
        api(`repos/${name}/branches?per_page=100`, "name"),
      ]);
      const value = [
        repository.defaultBranch,
        ...rows.map((row) => row.name).filter((branch) => branch !== repository.defaultBranch),
      ].slice(0, 300);
      branches.set(name.toLowerCase(), { at: Date.now(), value });
      return value;
    },
    /** The commit a branch points at now. */
    async head(name, branch) {
      const sha = await run(["api", `repos/${name}/commits/${encodeURIComponent(branch)}`, "--jq", ".sha"]);
      if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error(`${name} has no branch ${branch}`);
      return sha;
    },
  };
}

/** The clone URL of a GitHub `owner/repo`. */
export const cloneUrl = (name) => `https://github.com/${name}.git`;
