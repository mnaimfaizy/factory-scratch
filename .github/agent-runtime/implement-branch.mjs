// The implement Stage's branch name on the Launcher's path (ADR 0026): a
// trusted step computes it from the Caller's `branch_prefix` and
// `branch_name_template`, before any agent runs. The agent has no say in it.
//
// The rules are the ones the kit has always named branches by, so a Consumer's
// branch names do not change: the default is `<prefix>issue-<N>-<timestamp>`,
// lower case and at most 50 characters; a template may use {{prefix}},
// {{entityType}}, {{entityNumber}}, {{timestamp}}, {{sha}}, {{label}} and
// {{description}}. A template whose name is taken, or is not a valid branch
// name, falls back to the default; a taken default gets a number.
//
// The issue's title and label are untrusted. Only their ASCII letters, digits
// and hyphens reach a name.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const NAME = /^[a-zA-Z0-9@_][a-zA-Z0-9/_.#+,@()-]*$/;
const DEFAULT_MAX = 50;
const TRIES = 20;

const kebab = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** `YYYYMMDD-HHMM`, in UTC. */
const stamp = (now) =>
  `${now.toISOString().slice(0, 10).replaceAll("-", "")}-${now.toISOString().slice(11, 16).replace(":", "")}`;

/** Whether git and the naming rules accept `name` as a branch name. */
export function validName(name) {
  if (!NAME.test(name)) return false;
  try {
    execFileSync("git", ["check-ref-format", "--branch", name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The first free name.
 * @param {{
 *   prefix: string, template: string, issue: string, title: string,
 *   label: string | null, sha: string, base: string, now: Date,
 *   taken: (name: string) => boolean,
 * }} opts
 */
export function branchName({ prefix, template, issue, title, label, sha, base, now, taken }) {
  const free = (name) => validName(name) && name !== base && !taken(name);
  if (template) {
    const values = {
      prefix,
      entityType: "issue",
      entityNumber: issue,
      timestamp: stamp(now),
      sha: sha.slice(0, 8),
      label: kebab(label) || "issue",
      description: String(title ?? "")
        .split(/\s+/)
        .map(kebab)
        .filter(Boolean)
        .slice(0, 5)
        .join("-"),
    };
    const name = template
      .replace(/\{\{(\w+)\}\}/g, (all, key) => (Object.hasOwn(values, key) ? values[key] : all))
      .replace(/\/{2,}/g, "/")
      .replace(/^\/|\/$/g, "");
    if (free(name)) return name;
  }
  const plain = `${prefix}issue-${issue}-${stamp(now)}`.toLowerCase().slice(0, DEFAULT_MAX);
  if (free(plain)) return plain;
  for (let n = 2; n <= TRIES; n++) {
    const numbered = `${plain.slice(0, DEFAULT_MAX - 3)}-${n}`;
    if (free(numbered)) return numbered;
  }
  throw new Error("no free branch name could be made from branch_prefix and the issue number");
}

const api = (path) =>
  JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));

function main() {
  const env = process.env;
  const issue = env.ISSUE ?? "";
  if (!/^[1-9][0-9]*$/.test(issue)) throw new Error("the issue number is not valid");
  if (!/^[0-9a-f]{40}$/.test(env.BASE_SHA ?? "")) throw new Error("BASE_SHA must be a full sha");
  const slug = env.GITHUB_REPOSITORY;
  const { title, labels = [] } = api(`repos/${slug}/issues/${issue}`);
  const name = branchName({
    prefix: env.BRANCH_PREFIX ?? "",
    template: env.BRANCH_NAME_TEMPLATE ?? "",
    issue,
    title,
    label: labels.map((l) => l.name).find((l) => l !== env.TRIGGER_LABEL) ?? null,
    sha: env.BASE_SHA,
    base: env.BASE_BRANCH,
    now: new Date(),
    taken: (name) => {
      const ref = name.split("/").map(encodeURIComponent).join("/");
      return api(`repos/${slug}/git/matching-refs/heads/${ref}`).some(
        (found) => found.ref === `refs/heads/${name}`,
      );
    },
  });
  console.log(`Branch: ${name}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `branch=${name}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (e) {
    console.error(`::error title=Branch name::${String(e.message).split("\n")[0]}.`);
    process.exitCode = 1;
  }
}
