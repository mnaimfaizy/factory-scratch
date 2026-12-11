// Delivers a `pr` security audit's Fix pass patch outside the Factory (ADR
// 0055), run from the trusted commit in a job where no agent runs.
//
//   node security-push.mjs route|push|suggest --pr <n> --head <sha>
//        --result fixed|suggest --bundle <file> --ledger <path>
//        --threat-model <path> [--power <path>]... [--trusted-branch <name>]
//
//   route    writes `route=push|suggest|none` to GITHUB_OUTPUT: push only a
//            `fixed` patch, to a same-repository pull request's own branch,
//            never the default or the trusted branch
//   push     commits the patch as the fix token's user, under the kit's fixed
//            committer name and message, pushes it with
//            AGENT_KIT_SECURITY_FIX_TOKEN, so the new head starts CI and the
//            next audit, then marks the audited head's draft advisory fixed
//            with ADVISORY_TOKEN
//   suggest  posts the patch as a pull request review of suggestion blocks
//            under a constant body, with GH_TOKEN
//
// The patch is checked again as git objects before either. Nothing of a
// finding, an advisory or a token is printed.

import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkPatch, FIX_COMMIT_MESSAGE, FIX_IDENTITY } from "./security-fix.mjs";

/**
 * The committer of every commit the kit pushes. With the fixed message it is how
 * the next audit knows its own fix and runs no second Fix pass on it (the
 * security audit workflow matches the same two).
 */
export const FIX_COMMITTER_NAME = "Agent-kit security fix";

/** The whole text of the review that carries the suggestions. */
export const REVIEW_BODY = [
  "**Agent-kit security audit**: changes suggested by the Fix pass.",
  "",
  "The kit did not push them: read each one before you apply it. A new, deleted or binary file, " +
    "a change to lines this pull request does not show, and any change after the first fifty, " +
    "are not suggested here. The whole patch is the `security-fix-patch` artifact of the audit " +
    "run, kept for one day.",
].join("\n");

const FIXED_LINE = "- **Fixed:** before merge, by the Fix pass";
const INTRODUCED = /^- \*\*Introduced:\*\*[ \t]*yes[ \t]*\r?$/i;
/** GitHub's limit on an advisory description. */
const MAX_DESCRIPTION = 65_535;
const MAX_COMMENTS = 50;

class Refusal extends Error {}

/**
 * Where a patch goes: `push`, `suggest`, or `none` when the pull request is
 * closed or its head is no longer the audited one.
 * @returns {"push" | "suggest" | "none"}
 */
export function route({ pull, repository, head, result, trustedBranch }) {
  if (result !== "fixed" && result !== "suggest") return "none";
  if (pull?.state !== "open" || pull.head?.sha !== head) return "none";
  const same = pull.head.repo?.full_name?.toLowerCase() === repository.toLowerCase();
  const shared = [pull.base?.repo?.default_branch, trustedBranch].includes(pull.head.ref);
  return result === "fixed" && same && !shared ? "push" : "suggest";
}

/**
 * A draft's description with each Introduced finding marked fixed, or null when
 * it is not the draft of `head`'s audit or there is nothing to add. Only a
 * description that starts with the head's marker counts: the same text further
 * down is the agent's report.
 */
export function markFixed(description, head) {
  const marker = `<!-- agent-kit:security-fix-pending head=${head} -->`;
  if (!description?.startsWith(marker)) return null;
  const lines = description.split("\n");
  const marked = lines.flatMap((line, at) =>
    INTRODUCED.test(line) && lines[at + 1]?.trimEnd() !== FIXED_LINE ? [line, FIXED_LINE] : [line],
  );
  if (marked.length === lines.length) return null;
  return marked.join("\n").slice(0, MAX_DESCRIPTION);
}

function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** The lines of a blob, without the newline that ends the file. */
function blobLines(cwd, commit, path) {
  const lines = git(cwd, ["cat-file", "blob", `${commit}:${path}`]).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * What turns the head's file into the patch's, as ranges of head lines and what
 * replaces each. An insertion hangs on a neighbouring line, kept in its
 * replacement, and ranges that then touch are one.
 */
function replacements(cwd, head, tip, path) {
  const before = blobLines(cwd, head, path);
  const after = blobLines(cwd, tip, path);
  if (before.length === 0) return [];
  const diff = git(cwd, [
    "diff",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    `${head}:${path}`,
    `${tip}:${path}`,
  ]);
  const found = [];
  for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [, from, removed = "1", to, added = "1"] = hunk;
    const lines = after.slice(Number(to) - 1, Number(to) - 1 + Number(added));
    let start = Number(from);
    let end = start + Number(removed) - 1;
    if (Number(removed) === 0) {
      const above = start >= 1;
      start = end = above ? start : 1;
      if (above) lines.unshift(before[start - 1]);
      else lines.push(before[0]);
    }
    const last = found.at(-1);
    if (last && start === last.end + 1) {
      last.end = end;
      last.lines.push(...lines);
    } else {
      found.push({ start, end, lines });
    }
  }
  return found;
}

function suggestionBody(lines) {
  const text = lines.map((line) => line.replace(/\r$/, ""));
  const longest = Math.max(
    2,
    ...text.flatMap((l) => l.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(longest + 1);
  return [`${fence}suggestion`, ...text, fence].join("\n");
}

/**
 * The review comments that suggest the patch: one per changed range of a
 * modified file whose lines the pull request's diff shows, since GitHub takes a
 * suggestion nowhere else. Each body is the suggestion block alone.
 * @param {{ cwd: string, head: string, tip: string, files: { filename: string, patch?: string }[] }} input
 */
export function suggestionComments({ cwd, head, tip, files }) {
  const fields = git(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", head, tip]);
  const parts = fields.split("\0");
  const comments = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const path = parts[at + 1];
    const patch = parts[at] === "M" && files.find((f) => f.filename === path)?.patch;
    if (!patch) continue;
    const shown = [...patch.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map(
      ([, from, count = "1"]) => [Number(from), Number(from) + Number(count) - 1],
    );
    for (const { start, end, lines } of replacements(cwd, head, tip, path)) {
      if (!shown.some(([first, last]) => start >= first && end <= last)) continue;
      comments.push({
        path,
        ...(start < end ? { start_line: start, start_side: "RIGHT" } : {}),
        line: end,
        side: "RIGHT",
        body: suggestionBody(lines),
      });
    }
  }
  return comments.slice(0, MAX_COMMENTS);
}

/** `gh api`, with one token and no other. */
function gh(args, token, input) {
  const env = { ...process.env, GH_TOKEN: token };
  delete env.GITHUB_TOKEN;
  return execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    env,
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

const ghLines = (path, fields, token) =>
  gh(["--paginate", path, "--jq", `.[] | {${fields}} | @json`], token)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/** The checked patch's tree on the audited head, committed by the kit for the token's user. */
function fixCommit(head, tip, token) {
  let user;
  try {
    user = JSON.parse(gh(["user"], token));
  } catch {
    throw new Refusal(
      "GitHub did not say whose AGENT_KIT_SECURITY_FIX_TOKEN is: nothing is pushed.",
    );
  }
  return git(
    process.cwd(),
    ["commit-tree", `${tip}^{tree}`, "-p", head, "-m", FIX_COMMIT_MESSAGE],
    {
      GIT_AUTHOR_NAME: FIX_IDENTITY.name,
      GIT_AUTHOR_EMAIL: FIX_IDENTITY.email,
      GIT_COMMITTER_NAME: FIX_COMMITTER_NAME,
      GIT_COMMITTER_EMAIL: `${user.id}+${user.login}@users.noreply.github.com`,
    },
  ).trim();
}

/** git's authentication for one command, never in the URL or `.git/config`. */
function auth(token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${process.env.GITHUB_SERVER_URL}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

const repositoryUrl = () => `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}.git`;

function readPull(values) {
  if (!/^[0-9]+$/.test(values.pr ?? "")) throw new Refusal("--pr is not a pull request number.");
  const repository = process.env.GITHUB_REPOSITORY;
  const pull = JSON.parse(gh([`repos/${repository}/pulls/${values.pr}`], process.env.GH_TOKEN));
  const way = route({
    pull,
    repository,
    head: values.head,
    result: values.result,
    trustedBranch: values["trusted-branch"],
  });
  return { pull, way };
}

/** The patch, checked again here, with the audited head fetched to check it on. */
function readChecked(values) {
  const cwd = process.cwd();
  git(
    cwd,
    ["fetch", "--quiet", "--no-tags", repositoryUrl(), `refs/pull/${values.pr}/head`],
    auth(process.env.GH_TOKEN),
  );
  return checkPatch({
    cwd,
    head: values.head,
    bundle: values.bundle,
    ledger: values.ledger,
    threatModel: values["threat-model"],
    power: values.power,
  });
}

function push(values) {
  const fixToken = process.env.AGENT_KIT_SECURITY_FIX_TOKEN;
  if (!fixToken) {
    throw new Refusal("The AGENT_KIT_SECURITY_FIX_TOKEN secret is missing: nothing is pushed.");
  }
  const { pull, way } = readPull(values);
  if (way !== "push") throw new Refusal("This pull request's branch is not one to push to.");
  const { result, tip } = readChecked(values);
  if (result !== "fixed") throw new Refusal("The patch is not one the kit may push.");
  const ref = `refs/heads/${pull.head.ref}`;
  const commit = fixCommit(values.head, tip, fixToken);
  try {
    // The lease: only onto the audited head, never a branch that moved.
    git(
      process.cwd(),
      [
        "push",
        "--quiet",
        `--force-with-lease=${ref}:${values.head}`,
        repositoryUrl(),
        `${commit}:${ref}`,
      ],
      auth(fixToken),
    );
  } catch {
    throw new Refusal(
      "GitHub rejected the push: the branch moved, or AGENT_KIT_SECURITY_FIX_TOKEN cannot write it.",
    );
  }
  console.log("Pushed the Fix pass patch. The new head gets its own audit.");
  markAdvisories(values.head);
}

/** After a push that succeeded, and only then (docs/security-audit.md). */
function markAdvisories(head) {
  const token = process.env.ADVISORY_TOKEN;
  const base = `repos/${process.env.GITHUB_REPOSITORY}/security-advisories`;
  try {
    const drafts = ghLines(`${base}?state=draft&per_page=100`, "ghsa_id, description", token);
    let marked = 0;
    for (const draft of drafts) {
      const description = markFixed(draft.description, head);
      if (description === null) continue;
      gh(
        ["--method", "PATCH", `${base}/${draft.ghsa_id}`, "--input", "-"],
        token,
        JSON.stringify({ description }),
      );
      marked++;
    }
    if (marked === 0) {
      console.log(
        "::warning title=No advisory marked::The fix was pushed, but no draft advisory carries this head's marker.",
      );
    }
  } catch {
    throw new Refusal("The fix was pushed, but its draft advisory could not be marked fixed.");
  }
}

function suggest(values) {
  const { way } = readPull(values);
  if (way === "none") {
    console.log("The pull request is closed or has moved on: nothing to suggest.");
    return;
  }
  const { result, tip } = readChecked(values);
  if (result === "held") throw new Refusal("The patch is not one the kit may suggest.");
  const token = process.env.GH_TOKEN;
  const base = `repos/${process.env.GITHUB_REPOSITORY}/pulls/${values.pr}`;
  const files = ghLines(`${base}/files?per_page=100`, "filename, patch", token);
  const comments = suggestionComments({ cwd: process.cwd(), head: values.head, tip, files });
  const post = (review) =>
    gh(
      ["--method", "POST", `${base}/reviews`, "--input", "-"],
      token,
      JSON.stringify({ commit_id: values.head, event: "COMMENT", body: REVIEW_BODY, ...review }),
    );
  const refused = () => new Refusal("The review with the suggestions could not be posted.");
  try {
    post(comments.length ? { comments } : {});
  } catch {
    // GitHub refuses a whole review for one comment it cannot place.
    if (!comments.length) throw refused();
    try {
      post({});
    } catch {
      throw refused();
    }
    console.log(
      "::warning title=Suggestions not posted::GitHub refused the suggestions, so the review went up without them. The patch is in the security-fix-patch artifact.",
    );
    return;
  }
  console.log("Posted the Fix pass patch as a review.");
}

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      pr: { type: "string" },
      head: { type: "string" },
      result: { type: "string" },
      bundle: { type: "string" },
      ledger: { type: "string" },
      "threat-model": { type: "string" },
      power: { type: "string", multiple: true },
      "trusted-branch": { type: "string" },
    },
  });
  const [command] = positionals;
  if (command === "route") {
    appendFileSync(process.env.GITHUB_OUTPUT, `route=${readPull(values).way}\n`);
  } else if (command === "push") push(values);
  else if (command === "suggest") suggest(values);
  else throw new Refusal("Expected route, push or suggest.");
}

// By the real path, as security-fix.mjs does.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    // Only the kit's own messages: git's and gh's can quote the patch.
    const why = err instanceof Refusal ? err.message : "The Fix pass patch could not be delivered.";
    console.log(`::error title=Security fix not delivered::${why}`);
    process.exitCode = 1;
  }
}
