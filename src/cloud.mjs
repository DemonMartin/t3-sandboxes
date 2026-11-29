import { isAbsolute } from "node:path";
import { command } from "./io.mjs";
import { DEFAULT_ENVIRONMENT, repositoryName } from "./environments.mjs";
import { cloneUrl } from "./github.mjs";
import { sizeChoices } from "./sizes.mjs";

const list = (value) =>
  String(value ?? "")
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const short = (name) => name.split("/")[1] ?? name;

/** `owner/repo` of the GitHub project a draft was opened in, or null (no project, no remote). */
export async function projectRepository(projectDirectory) {
  if (typeof projectDirectory !== "string" || !isAbsolute(projectDirectory)) return null;
  const remote = await command("git", ["-C", projectDirectory, "remote", "get-url", "origin"], {
    timeout: 10000,
  }).catch(() => "");
  return remote ? repositoryName(remote) : null;
}

/** The repositories an environment starts a chat with; Default starts with the project's own. */
export function startingRepositories(environment, project) {
  if (environment.repositories.length) return environment.repositories;
  return environment.id === DEFAULT_ENVIRONMENT && project ? [project] : [];
}

/**
 * The environment a new draft starts with: the one that names the project's repository, else
 * Default for a project; without a project, the one used last.
 */
export async function startingEnvironment(environments, project) {
  if (project) return environments.forRepository(`https://github.com/${project}`);
  const all = await environments.list();
  const last = await environments.lastUsed();
  return all.find((e) => e.id === last) ?? all.find((e) => e.id === DEFAULT_ENVIRONMENT);
}

const repositoryDescription = (environment) =>
  environment.repositories.length
    ? environment.repositories.map(short).join(", ").slice(0, 200)
    : environment.id === DEFAULT_ENVIRONMENT
      ? "The project's repository, or none"
      : "No repositories";

/**
 * What the composer offers before a sandbox chat's first send: where it runs (environment),
 * what it works on (repositories, several allowed) and from which branch, and its size.
 * Picking an environment fills in its repositories and size; the user can change both after.
 */
export async function launchOptions({ environments, github, sizes, defaultSize, input }) {
  const picked = input.picked && typeof input.picked === "object" ? input.picked : {};
  const project = await projectRepository(input.projectDirectory);
  const all = await environments.list();
  const fallback = await startingEnvironment(environments, project);
  const environment = all.find((e) => e.id === picked.environment) ?? fallback;
  const sizeOf = (e) => (sizes.some((size) => size.id === e.size) ? e.size : defaultSize);
  const repositories =
    picked.repositories === undefined
      ? startingRepositories(environment, project)
      : list(picked.repositories);

  // Picked repositories first, in the order picked, then the rest as GitHub lists them.
  const known = await github.list().catch(() => []);
  const names = [];
  const add = (name) => {
    if (name && !names.some((entry) => same(entry, name))) names.push(name);
  };
  repositories.forEach(add);
  if (project) add(project);
  all.flatMap((e) => e.repositories).forEach(add);
  known.forEach((row) => add(row.name));
  const details = new Map(known.map((row) => [row.name.toLowerCase(), row]));

  const options = [
    {
      name: "environment",
      label: "Environment",
      icon: "environment",
      value: environment.id,
      choices: all.map((e) => ({
        label: e.name,
        value: e.id,
        description: repositoryDescription(e),
        sets: {
          repositories: startingRepositories(e, project).join("\n"),
          size: sizeOf(e),
        },
        edit: {
          name: e.name,
          repositories: e.repositories.join("\n"),
          size: e.size || "default",
          env: e.env,
          setup: e.setup,
          start: e.start,
        },
        ...(e.id === DEFAULT_ENVIRONMENT ? {} : { removable: true }),
      })),
      create: {
        label: "New environment",
        command: "environment-save",
        input: {},
        remove: "environment-delete",
        reorder: "environment-order",
        fields: [
          { name: "name", label: "Name", kind: "text", required: true },
          {
            name: "repositories",
            label: "Repositories (owner/repo, one per line)",
            kind: "multiline",
            value: repositories.join("\n"),
          },
          {
            name: "size",
            label: "Size",
            kind: "select",
            value: "default",
            options: [
              { label: "Default size", value: "default" },
              ...sizes.map((size) => ({ label: size.id, value: size.id })),
            ],
          },
          { name: "env", label: "Environment variables (KEY=VALUE per line)", kind: "multiline" },
          { name: "setup", label: "Setup script (runs once, then snapshotted)", kind: "multiline" },
          { name: "start", label: "Start script (runs on every start)", kind: "multiline" },
        ],
      },
    },
    {
      name: "repositories",
      label: "Repositories",
      icon: "repository",
      multiple: true,
      placeholder: "No repository",
      value: repositories
        .map((name) => names.find((entry) => same(entry, name)))
        .filter(Boolean)
        .join("\n"),
      choices: names.slice(0, 300).map((name) => {
        const row = details.get(name.toLowerCase());
        return {
          label: short(name),
          value: name,
          description: [name.split("/")[0], row?.private ? "private" : null]
            .filter(Boolean)
            .join(" · "),
        };
      }),
    },
  ];

  // The branch of the first repository; a project's own repository has T3's branch control.
  const primary = repositories[0];
  if (primary && !(project && same(primary, project))) {
    const branches = await github
      .branches(primary)
      .catch(async () => [(await github.describe(primary).catch(() => null))?.defaultBranch ?? "main"]);
    options.push({
      name: "ref",
      label: `Branch of ${short(primary)}`,
      icon: "branch",
      value: branches[0],
      choices: branches.map((branch) => ({ label: branch, value: branch })),
    });
  }
  if (sizes.length >= 2)
    options.push({
      name: "size",
      label: "Sandbox size",
      icon: "size",
      value: sizeOf(environment),
      ...sizeChoices(sizes),
    });
  return { $t3: "launch-options", options };
}

/**
 * What a sandbox chat starts with, from the picks the composer sent: the environment, and each
 * repository with the commit to start from. The first repository is the one the chat works in;
 * the others are checked out beside it. Null when the composer sent no picks (an older client):
 * the caller then starts from the project as before.
 */
export async function resolveLaunch({ environments, github, input }) {
  if (typeof input.repositories !== "string") return null;
  const environment =
    (await environments.find(String(input.environment ?? ""))) ??
    (await environments.find(DEFAULT_ENVIRONMENT));
  const project = await projectRepository(input.projectDirectory);
  const names = list(input.repositories);
  if (names.length > 10) throw new Error("Pick at most 10 repositories");
  const repositories = [];
  for (const [index, wanted] of names.entries()) {
    if (!repositoryName(wanted)) throw new Error(`Not a GitHub repository: ${wanted.slice(0, 80)}`);
    const repository = await github.describe(wanted).catch(() => {
      throw new Error(`GitHub does not show ${wanted}, or this machine cannot read it`);
    });
    let branch = repository.defaultBranch;
    if (index === 0) {
      const asked =
        typeof input.ref === "string" && input.ref
          ? input.ref
          : project && same(project, repository.name) && typeof input.branch === "string"
            ? input.branch.replace(/^origin\//, "")
            : "";
      if (asked && /^[A-Za-z0-9._\/-]+$/.test(asked)) branch = asked;
    }
    const base = await github
      .head(repository.name, branch)
      .catch(() => github.head(repository.name, repository.defaultBranch));
    repositories.push({ name: repository.name, repository: cloneUrl(repository.name), base });
  }
  await environments.remember(environment.id);
  const [primary, ...extra] = repositories;
  return {
    sandboxEnvironment: environment.id,
    repository: primary?.repository ?? null,
    base: primary?.base ?? null,
    extraRepositories: extra.map(({ repository, base }) => ({ repository, base })),
    projectTitle: primary ? short(primary.name) : "No project",
  };
}
