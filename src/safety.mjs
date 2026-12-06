export function workspaceSafetyScript(directory) {
  return `(${inspect.toString()})(${JSON.stringify(directory)}, require("node:child_process").execFileSync, require("node:fs").existsSync)`;
}
function inspect(directory, run, exists) {
  const git = (path, args, options = {}) =>
    run("git", ["-C", path, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      ...options,
    }).trim();
  // No workspace: nothing can be lost. A folder that is not a checkout cannot be checked.
  if (!exists(directory)) return process.stdout.write("safe");
  try {
    git(directory, ["rev-parse", "--git-dir"]);
  } catch {
    return process.stdout.write("unsafe");
  }
  // Fresh remote refs make the check exact; without them (offline, slow remote) it errs toward
  // "unsafe", never toward losing work.
  try {
    git(directory, ["fetch", "--all", "--prune"], { timeout: 20000 });
  } catch {}
  const paths = git(directory, ["worktree", "list", "--porcelain", "-z"])
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice(9));
  process.stdout.write(
    paths.length > 0 &&
      paths.every(
        (path) =>
          !git(path, ["status", "--porcelain"]) &&
          git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]) === "0",
      )
      ? "safe"
      : "unsafe",
  );
}
