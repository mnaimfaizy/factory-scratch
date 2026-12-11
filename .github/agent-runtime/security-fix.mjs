// The trusted verdict of a `pr` security audit (ADR 0055), run from the trusted
// commit in a step where no agent runs.
//
//   node security-fix.mjs --report <file> --head <sha> --ledger <path>
//        --threat-model <path> [--bundle <file>] [--power <path>]...
//
// It reads which findings the pull request Introduced, checks the Fix pass's
// patch (a git bundle of one commit on the head) as git objects, and writes
// `result=<word>` to GITHUB_OUTPUT:
//
//   clean    no finding, or Pre-existing findings alone
//   held     a finding it cannot place, or an Introduced one with no usable patch
//   fixed    Introduced findings, and a patch on ordinary paths alone
//   suggest  Introduced findings, and a patch that touches a power path, which
//            the kit never pushes: workflows, local actions, the kit's runtime,
//            every harness's config and instruction files (implement's
//            protected paths), the threat model, and each --power path
//
// A patch that touches the findings ledger, adds a symbolic link or submodule,
// names a path unsafe to check out, or is not that one commit under the fixed
// message and author is refused: held. It pushes nothing: security-push.mjs, in
// a job of its own, does. A patch it accepts
// is written back over the bundle as that one commit alone, so nothing else the
// agent put in the file is handed on.
//
// The report and the bundle are the agent's: both are read as data, and nothing
// of them, nor of git's output about them, is printed.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRefusedInRound, isUnportablePath } from "../agent-review-response/review-response.mjs";
import { isHarnessPath, LOCAL_ACTIONS } from "./implement-publish.mjs";

/** The patch's commit message and author (cli/src/stage/audit.mjs holds the same). */
export const FIX_COMMIT_MESSAGE = "fix(security): apply the security audit Fix pass";
export const FIX_IDENTITY = Object.freeze({
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
});

const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;
const REF = "refs/agent-kit/security-fix";

/**
 * Where a `pr` report's findings stand: `clean` (none, or none Introduced),
 * `fix` (at least one Introduced and every one placed) or `held` (one it
 * cannot place, or a report whose count is missing or does not add up).
 * cli/src/stage/audit.mjs holds the same.
 * @param {string} report
 * @returns {"clean" | "fix" | "held"}
 */
export function placeFindings(report) {
  const findings = [];
  let current = null;
  /** A finding's field under no heading read as a finding: one was missed. */
  let astray = false;
  for (const line of report.split(/\r?\n/)) {
    if (/^### F[0-9]+ [—-]/.test(line)) findings.push((current = []));
    else if (/^###? /.test(line)) current = null;
    else if (!current) {
      astray ||= /^\s*[-*] \*\*(?:Severity|Introduced):\*\*/.test(line);
    } else {
      const marked = /^- \*\*Introduced:\*\*(.*)$/.exec(line);
      if (marked) current.push(marked[1].trim().toLowerCase());
    }
  }
  const counts = [...report.matchAll(/^- \*\*Finding count:\*\*(.*)$/gm)];
  const header = counts.at(-1)?.[1].trim();
  if (astray || header !== String(findings.length)) return "held";
  const placed = findings.map((marks) => (marks.length === 1 ? marks[0] : "unsure"));
  if (placed.some((value) => value !== "yes" && value !== "no")) return "held";
  return placed.includes("yes") ? "fix" : "clean";
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** A path as a case-insensitive checkout sees it. */
const fold = (path) =>
  path
    .split("/")
    .map((segment) => segment.toLowerCase().replace(/[. ]+$/, ""))
    .join("/");

const plain = (path) => path.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");

/** Where `path` leads through its first symbolic link at `commit`, or null with none. */
function followLink(cwd, commit, path) {
  const segments = path.split("/");
  for (let end = 1; end <= segments.length; end++) {
    const prefix = segments.slice(0, end).join("/");
    const entry = /^120000 blob ([0-9a-f]+)\t/.exec(git(cwd, ["ls-tree", commit, "--", prefix]));
    if (!entry) continue;
    const target = git(cwd, ["cat-file", "blob", entry[1]]);
    return posix.join(posix.dirname(prefix), target, ...segments.slice(end));
  }
  return null;
}

/**
 * Every name a protected path goes by: itself, what the head's symbolic links
 * take it to, and for a skill the folder under `skills/` that a repository
 * links it from.
 */
function namesOf(cwd, head, path) {
  const names = [path];
  for (let at = path; at !== null && names.length <= 8;) {
    at = followLink(cwd, head, at);
    if (at !== null) names.push(plain(at));
  }
  const skill = /^\.(?:agents|claude)\/skills\/([^/]+)(.*)$/.exec(path);
  if (skill) names.push(`skills/${skill[1]}${skill[2]}`);
  return names;
}

/** Is the bundle's one commit on `head` the Fix pass's, under its fixed message and author? */
function isFixCommit(cwd, tip, head) {
  const raw = git(cwd, ["cat-file", "commit", tip]);
  const end = raw.indexOf("\n\n");
  const headers = raw.slice(0, end).split("\n");
  const who = `${FIX_IDENTITY.name} <${FIX_IDENTITY.email}> `;
  const signed = (line, role) =>
    line.startsWith(`${role} ${who}`) &&
    /^[0-9]+ [+-][0-9]{4}$/.test(line.slice(role.length + 1 + who.length));
  return (
    headers.length === 4 &&
    /^tree [0-9a-f]+$/.test(headers[0]) &&
    headers[1] === `parent ${head}` &&
    signed(headers[2], "author") &&
    signed(headers[3], "committer") &&
    raw.slice(end + 2) === `${FIX_COMMIT_MESSAGE}\n`
  );
}

/**
 * The patch's commit and the paths it changes, or null when it is refused.
 * Throws when git cannot read it.
 */
function readPatch({ cwd, bundle, head, ledger }) {
  if (!/^[0-9a-f]{40}$/.test(head)) return null;
  const stat = statSync(bundle, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_BUNDLE_BYTES) return null;
  if (!readFileSync(bundle).subarray(0, 16).toString().startsWith("# v2 git bundle\n")) return null;
  // The bundle names its tip HEAD; the refspec is ours. fsck on the way in.
  git(cwd, [
    "-c",
    "fetch.fsckObjects=true",
    "-c",
    "transfer.fsckObjects=true",
    ...["hasDotgit", "hasDot", "hasDotdot", "zeroPaddedFilemode"].flatMap((id) => [
      "-c",
      `fetch.fsck.${id}=error`,
    ]),
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-auto-maintenance",
    "--no-write-fetch-head",
    resolve(cwd, bundle),
    `+HEAD:${REF}`,
  ]);
  const tip = git(cwd, ["rev-parse", "--verify", `${REF}^{commit}`]).trim();
  if (!isFixCommit(cwd, tip, head)) return null;
  const ledgers = namesOf(cwd, head, ledger).map(fold);
  const fields = git(cwd, ["diff-tree", "-r", "-z", "--no-renames", head, tip]).split("\0");
  const paths = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const mode = fields[at].split(" ")[1];
    const path = fields[at + 1];
    if (mode === "120000" || mode === "160000") return null;
    if (isUnportablePath(path) || ledgers.includes(fold(path))) return null;
    paths.push(path);
  }
  return paths.length ? { tip, paths } : null;
}

/** Write the bundle again: our header, and a pack of what `tip` adds to `head`. */
function rewriteBundle({ cwd, bundle, head, tip }) {
  const pack = execFileSync("git", ["pack-objects", "--stdout", "--revs", "-q"], {
    cwd,
    input: `${tip}\n^${head}\n`,
    stdio: ["pipe", "pipe", "ignore"],
    maxBuffer: MAX_BUNDLE_BYTES,
  });
  const header = Buffer.from(`# v2 git bundle\n-${head}\n${tip} HEAD\n\n`);
  writeFileSync(resolve(cwd, bundle), Buffer.concat([header, pack]));
}

/**
 * The Fix pass's patch checked as git objects: `fixed` (ordinary paths alone),
 * `suggest` (it touches a power path) or `held` (refused). A patch it accepts is
 * written back over the bundle as that one commit alone, and `tip` is that
 * commit. The push step checks it again with this before it pushes.
 * @param {{ ledger: string, threatModel: string, power?: string[], cwd?: string, head?: string, bundle?: string }} input
 * @returns {{ result: "held" | "fixed" | "suggest", tip?: string }}
 */
export function checkPatch({ ledger, threatModel, power = [], cwd, head, bundle }) {
  if (!bundle || !head || !cwd) return { result: "held" };
  try {
    const patch = readPatch({ cwd, bundle, head, ledger: plain(ledger) });
    if (patch === null) return { result: "held" };
    const guarded = [threatModel, ...power].map(plain).filter(Boolean);
    const extra = [LOCAL_ACTIONS, ...guarded.flatMap((path) => namesOf(cwd, head, path))];
    const result = patch.paths.some((path) => isRefusedInRound(path, extra) || isHarnessPath(path))
      ? "suggest"
      : "fixed";
    rewriteBundle({ cwd, bundle, head, tip: patch.tip });
    return { result, tip: patch.tip };
  } catch {
    return { result: "held" };
  }
}

/**
 * The audit's one word. `bundle` is the Fix pass's patch, when one came out;
 * for `fixed` and `suggest` the file is rewritten to the checked commit alone.
 * @param {{ report: string, ledger: string, threatModel: string, power?: string[], cwd?: string, head?: string, bundle?: string }} input
 * @returns {"clean" | "held" | "fixed" | "suggest"}
 */
export function auditResult({ report, ...patch }) {
  const placed = placeFindings(report);
  return placed === "fix" ? checkPatch(patch).result : placed;
}

function main(argv) {
  let result = "held";
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        report: { type: "string" },
        bundle: { type: "string" },
        head: { type: "string" },
        ledger: { type: "string" },
        "threat-model": { type: "string" },
        power: { type: "string", multiple: true },
      },
    });
    result = auditResult({
      report: readFileSync(values.report, "utf8"),
      ledger: values.ledger,
      threatModel: values["threat-model"],
      power: values.power,
      cwd: process.cwd(),
      head: values.head,
      bundle: values.bundle,
    });
  } catch {
    // Held: why is not printed, since it can quote the report or the patch.
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `result=${result}\n`);
  else console.log(`result=${result}`);
}

// By the real path: Node names this module by it, and the staged copy may be
// reached through a link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2));
}
