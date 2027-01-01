// Makes what the owner tags. It does not tag, and it does not push.
//   npm run release            checks everything, builds, and makes the release commit
//   npm run release -- --dry   the same, without making the commit
//
// An editor depends on a tag of this repository, and gets what is in the tagged
// commit: so that commit has to carry the built files, which `main` does not.
// This makes it: a commit on the local branch `release` whose tree is `main`'s
// plus `dist/`. Then it prints the two commands that publish it, for the owner.
//
// It refuses unless every one of these holds, so that a tag is always something
// that passed:
//   - the working tree is clean, on `main`, and `main` is what the remote has;
//   - the version in package.json is new: no tag `v<version>` exists;
//   - the surface is approved by the owner (SURFACE.json), and matches the code;
//   - nothing runs at install: no install script here or in a runtime dependency;
//   - typecheck, the tests, the demo's check in a real browser, and the check of the
//     page's WebSocket beside the browser's own (docs/ws-shim-proof.md) all pass.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dry = process.argv.includes("--dry");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const tryGit = (...args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const stop = (why) => {
  console.error(`No release: ${why}`);
  process.exit(1);
};
const run = (name, command, args) => {
  process.stdout.write(`${name}… `);
  const r = spawnSync(command, args, { cwd: root, encoding: "utf8", env: process.env });
  if (r.status !== 0) {
    console.log("failed");
    console.error((r.stdout + r.stderr).split("\n").slice(-25).join("\n"));
    stop(`${name} failed`);
  }
  console.log("ok");
};

/** The scripts npm runs by itself when a package is installed. A release has none. */
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"];

/** Why these packages must not be released, as far as install scripts go: an empty list if they may. */
export function installScriptProblems(pkg, lock) {
  const out = [];
  for (const name of INSTALL_SCRIPTS) if (pkg.scripts?.[name]) out.push(`package.json has a "${name}" script`);
  // Every package a user of this one would install: the runtime dependencies, and theirs.
  const seen = new Set();
  const walk = (name) => {
    const entry = lock.packages?.[`node_modules/${name}`];
    if (!entry) return void out.push(`the lock file does not have ${name}`);
    if (seen.has(name)) return;
    seen.add(name);
    if (entry.hasInstallScript) out.push(`${name} runs a script at install`);
    for (const dep of Object.keys(entry.dependencies ?? {})) walk(dep);
  };
  for (const dep of Object.keys(pkg.dependencies ?? {})) walk(dep);
  return out;
}

/** Why the surface does not allow a release: null if it does. */
export function surfaceProblem(recorded) {
  const a = recorded?.approved;
  if (!a || typeof a.by !== "string" || !a.by || typeof a.on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(a.on)) return "SURFACE.json is not approved: its \"approved\" line needs the owner's name (by) and a date (on, as 2027-01-31), written by the owner";
  return null;
}

/** What must pass before a release is made, in this order: what it is called here, and its script in package.json. */
export const CHECKS = [
  ["typecheck", "typecheck"],
  ["the tests (the surface among them)", "test"],
  ["Linux in the demo page, in a browser", "check"],
  ["the page's WebSocket beside the browser's own, in a browser", "check:ws"],
];

const files = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const tag = `v${pkg.version}`;

  if (git("status", "--porcelain")) stop("there are changes that are not committed");
  if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") stop("this is not the branch main");
  run("asking the remote", "git", ["fetch", "--quiet", "--tags", "origin", "main"]);
  if (git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) stop("main here is not what the remote has");
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) stop(`"${pkg.version}" is not a version like 1.2.3`);
  if (tryGit("rev-parse", "--verify", "--quiet", `refs/tags/${tag}`)) stop(`${tag} exists already: a tag is never moved, a fix is a new version`);
  const surface = surfaceProblem(JSON.parse(readFileSync(join(root, "SURFACE.json"), "utf8")));
  if (surface) stop(surface);
  const scripts = installScriptProblems(pkg, lock);
  if (scripts.length) stop(scripts.join("; "));

  for (const [name, script] of CHECKS) run(name, "npm", ["run", "--silent", script]);
  rmSync(join(root, "dist"), { recursive: true, force: true });
  run("build", "npm", ["run", "--silent", "build"]);
  const built = files(join(root, "dist")).map((f) => relative(root, f));
  for (const [name, target] of Object.entries(pkg.exports)) {
    for (const path of typeof target === "string" ? [target] : Object.values(target)) {
      if (path.includes("*")) continue;
      if (!existsSync(join(root, path))) stop(`"${name}" in package.json names ${path}, which is not there`);
    }
  }

  if (dry) {
    console.log(`\n${tag} would be released: ${built.length} built files. Nothing was made (--dry).`);
    process.exit(0);
  }

  // The release commit: main's tree with dist/ added, made without leaving main or touching its index.
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  const gitWith = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  try {
    gitWith("read-tree", "HEAD");
    gitWith("add", "--force", "--", "dist");
    const tree = gitWith("write-tree");
    const main = git("rev-parse", "HEAD");
    const before = tryGit("rev-parse", "--verify", "--quiet", "refs/heads/release");
    const parents = [...(before ? ["-p", before] : []), "-p", main];
    const commit = git("commit-tree", tree, ...parents, "-m", `${tag}: main at ${main.slice(0, 7)}, with the built files`);
    git("update-ref", "refs/heads/release", commit);
    console.log(`\nThe release commit is ${commit.slice(0, 7)}, on the local branch release: main at ${main.slice(0, 7)} with ${built.length} built files.`);
    console.log("It is not tagged and not pushed. That is the owner's:\n");
    console.log(`  git tag ${tag} ${commit.slice(0, 12)}`);
    console.log(`  git push origin release ${tag}\n`);
    console.log(`Then add ${tag} to RELEASES.md, by pull request.`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
