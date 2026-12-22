import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const dryRun = process.argv.includes("--dry-run");
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
const capture = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

if (capture("git", ["status", "--porcelain"]) !== "" && !dryRun) {
  console.error("Working tree is dirty. Commit or stash before releasing.");
  process.exit(1);
}

let lastTag = "";
try {
  lastTag = capture("git", ["describe", "--tags", "--abbrev=0", "--match", "v*"]);
} catch {
  // no previous release tag
}

const range = lastTag ? `${lastTag}..HEAD` : "HEAD";
const log = capture("git", ["log", range, "--format=%s%x1f%b%x1e"]);
const commits = log
  .split("\x1e")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const [subject = "", body = ""] = entry.split("\x1f");
    return { subject: subject.trim(), body };
  });

if (commits.length === 0) {
  console.error(`No commits since ${lastTag || "the initial commit"}.`);
  process.exit(1);
}

let bump = "patch";
for (const { subject, body } of commits) {
  if (/^[a-z]+(\([^)]*\))?!:/i.test(subject) || /BREAKING[ -]CHANGE/i.test(body)) {
    bump = "major";
    break;
  }
  if (/^feat(\([^)]*\))?:/i.test(subject) && bump !== "minor") bump = "minor";
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
console.log(`${commits.length} commit(s) since ${lastTag || "start"} → ${bump} bump (${pkg.version})`);

if (dryRun) {
  console.log("Dry run: would run npm version and npm publish.");
  process.exit(0);
}

run("npm", ["version", bump, "-m", "chore(release): v%s"]);
run("npm", ["publish", "--access", "public"]);
console.log("Published. Push the release commit and tag with:");
console.log("  git push && git push --tags");
