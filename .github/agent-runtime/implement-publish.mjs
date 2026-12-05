// The trusted publish of the implement Stage on the Launcher (ADR 0026), run
// from the trusted commit in jobs where no agent ran.
//
//   push     validates the Stage result and the git bundle, then pushes the
//            bundle's tip to the branch a trusted step named. The bundle is
//            held to ADR 0005's rules (review-response.mjs `receiveRound`:
//            objects only, fsck'd, a straight line of at most twenty ordinary
//            commits on the base, no symlink or submodule, no workflow file,
//            no protected path, no path unsafe to check out), with local
//            actions and every harness's instruction files and config added
//            to the protected paths. Anything else pushes nothing.
//   open-pr  opens the draft pull request: the kit writes `Closes #<issue>`
//            and the contract notes, and the agent's title and body follow as
//            untrusted text, capped and with mentions and references broken.
//            APP_TOKEN, the Consumer's own GitHub App's, creates it when set;
//            every other call stays on GH_TOKEN, the job token.
//
// The result and the bundle are the agent's: both are read as data, and none of
// their text reaches a shell or the log.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { receiveRound } from "../agent-review-response/review-response.mjs";

/** The most the result holds (cli/src/stage/implement.mjs holds the same). */
export const MAX_RESULT_BYTES = 64 * 1024;
const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 20_000;
/** Refused beside ADR 0005's protected and workflow paths. */
export const LOCAL_ACTIONS = ".github/actions";
/**
 * What the other harnesses load from a checkout (each adapter's
 * `instructionFiles` and `checkoutConfig` beside ADR 0005's paths), refused at
 * any depth. A contract test holds this list to the adapters.
 */
const HARNESS_NAMES = new Set(
  [
    "AGENTS.override.md",
    "GEMINI.md",
    ".agent",
    ".agents",
    "_agent",
    "_agents",
    ".codex",
    ".cursor",
    ".cursorrules",
    ".env",
    ".gemini",
    ".opencode",
    "opencode.json",
    "opencode.jsonc",
  ].map((name) => name.toLowerCase()),
);

/** Does any segment of `path` name one, as a case-insensitive checkout sees it? */
export const isHarnessPath = (path) =>
  path.split("/").some((segment) => HARNESS_NAMES.has(segment.toLowerCase().replace(/[. ]+$/, "")));

/** Why `data` is no implement result, or null when it is one. */
export function invalidResult(data) {
  if (data.length > MAX_RESULT_BYTES) return "the result is over the size cap";
  let value;
  try {
    value = JSON.parse(data.toString("utf8"));
  } catch {
    return "the result is not JSON";
  }
  const isText = (v) => typeof v === "string" && v.trim() !== "";
  const shaped =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === "body,title" &&
    isText(value.title) &&
    isText(value.body);
  return shaped ? null : "the result is not one object with a title and a body";
}

function readResult(file) {
  let data;
  try {
    if (statSync(file).size > MAX_RESULT_BYTES) throw new Error("the result is over the size cap");
    data = readFileSync(file);
  } catch (e) {
    throw new Error(e.code ? "there is no result file" : e.message);
  }
  const why = invalidResult(data);
  if (why !== null) throw new Error(why);
  return JSON.parse(data.toString("utf8"));
}

/**
 * The agent's text made inert on GitHub: no mention notifies, no issue
 * reference or closing keyword links or closes anything, and no HTML comment
 * can pass for one of the kit's markers.
 */
export function neutralise(text) {
  const gap = "​";
  return (
    String(text)
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
      // An entity would spell any of the characters below.
      .replace(/&(?=#|commat;|num;)/gi, "&amp;")
      .replace(/@(?=[A-Za-z0-9])/g, `@${gap}`)
      .replace(/#(?=[0-9])/g, `#${gap}`)
      .replace(/\b(GH-)(?=[0-9])/gi, `$1${gap}`)
      .replace(/\/(issues|pull|discussions)\/(?=[0-9])/gi, `/$1/${gap}`)
      .replace(/<!--/g, "&lt;!--")
  );
}

const capped = (text, max) =>
  text.length > max ? `${text.slice(0, max)}\n\n_(truncated by agent-kit)_` : text;

/** The draft pull request's title and body. */
export function pullRequestText({ issue, verified, result }) {
  const line = neutralise(result.title).replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
  const title = line || `Implement the verified plan for #${issue}`;
  const body = [
    `Closes #${issue}`,
    "",
    "## Contract notes",
    "",
    "Written by agent-kit:",
    "",
    "- Opened as a draft by a trusted workflow step. The implementer held no GitHub credential and pushed nothing.",
    "- Its commits were validated before the push: no workflow file, local action or protected path, no merge, symbolic link or submodule.",
    verified === "passed"
      ? "- The caller's verify commands passed on the pushed commit, in a job with no write credential."
      : "- No verify commands are configured, so none ran.",
    "- Do not merge without a human review.",
    "",
    "## The implementer's description",
    "",
    "_Everything below is the agent's own text, not checked by agent-kit._",
    "",
    capped(neutralise(result.body), MAX_BODY_CHARS),
    "",
  ].join("\n");
  return { title, body };
}

function git(args, env) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  }).trim();
}

/** GH_TOKEN (the job token, or the App's), for one git command's environment alone. */
function tokenEnv() {
  const token = process.env.GH_TOKEN;
  if (!token) return {};
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${process.env.GITHUB_SERVER_URL}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

function checkBranch(branch, base) {
  let valid = /^[a-zA-Z0-9@_][a-zA-Z0-9/_.#+,@()-]*$/.test(branch ?? "");
  try {
    git(["check-ref-format", "--branch", branch]);
  } catch {
    valid = false;
  }
  if (!valid) throw new Error("the branch name is not valid");
  if (branch === base) throw new Error("the branch name is the base branch's");
}

function output(values) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}\n`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join(""));
}

function push({ bundle, result, baseSha, branch, baseBranch }) {
  readResult(result);
  checkBranch(branch, baseBranch);
  const stat = statSync(bundle, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_BUNDLE_BYTES) {
    throw new Error("there is no bundle file within the size cap");
  }
  let round;
  try {
    round = receiveRound({
      cwd: process.cwd(),
      bundle,
      start: baseSha,
      extraProtected: [LOCAL_ACTIONS],
    });
    if (round.commits.some((c) => c.paths.some(isHarnessPath))) {
      throw new Error("the round touches a protected path");
    }
  } catch (e) {
    // git's own error output can quote the bundle; the script's reasons do not.
    const why = e.stderr === undefined ? e.message : "git refused the bundle";
    throw new Error(`the bundle failed validation: ${why}`);
  }
  // An empty expected value: the push creates the branch or does nothing.
  git(
    [
      "push",
      "--quiet",
      `--force-with-lease=refs/heads/${branch}:`,
      "origin",
      `${round.tip}:refs/heads/${branch}`,
    ],
    tokenEnv(),
  );
  console.log(`Pushed ${round.commits.length} commit(s), tip ${round.tip}.`);
  output({ branch, sha: round.tip });
}

/** `gh api`, with a JSON request body on stdin; `token` replaces the job token. */
function api(path, { method, input, token } = {}) {
  const args = ["api", ...(method ? ["-X", method] : []), path];
  const options = { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
  if (token) options.env = { ...process.env, GH_TOKEN: token };
  if (input) {
    args.push("--input", "-");
    options.input = JSON.stringify(input);
  }
  return JSON.parse(execFileSync("gh", args, options) || "null");
}

function openPr({ issue, baseBranch, branch, sha, result, verified }) {
  if (!/^[1-9][0-9]*$/.test(issue ?? "")) throw new Error("the issue number is not valid");
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("--sha must be a full sha");
  if (!["passed", "none"].includes(verified)) throw new Error("--verified is passed or none");
  checkBranch(branch, baseBranch);
  const text = pullRequestText({ issue, verified, result: readResult(result) });
  const slug = process.env.GITHUB_REPOSITORY;
  const encoded = branch.split("/").map(encodeURIComponent).join("/");
  if (api(`repos/${slug}/git/ref/heads/${encoded}`).object.sha !== sha) {
    throw new Error("the branch moved after it was verified");
  }
  const head = encodeURIComponent(`${slug.split("/")[0]}:${branch}`);
  const [existing] = api(`repos/${slug}/pulls?state=open&head=${head}`);
  if (existing) {
    console.log(`A pull request is already open for the branch: ${existing.html_url}`);
    output({ number: existing.number, url: existing.html_url });
    return;
  }
  let pr;
  try {
    pr = api(`repos/${slug}/pulls`, {
      method: "POST",
      input: { ...text, head: branch, base: baseBranch, draft: true },
      // The Consumer's own GitHub App, when it has one: this call alone.
      token: process.env.APP_TOKEN,
    });
  } catch (e) {
    const compare = `${process.env.GITHUB_SERVER_URL}/${slug}/compare/${encodeURIComponent(baseBranch)}...${encoded}?expand=1`;
    const error = String(e.stderr || e.message)
      .replace(/```/g, "'''")
      .slice(0, 2000);
    api(`repos/${slug}/issues/${issue}/comments`, {
      method: "POST",
      input: {
        body: `Agent-kit could not open the draft pull request.\n\nExact error:\n\n\`\`\`\n${error}\n\`\`\`\n\nCompare link: ${compare}\n`,
      },
    });
    throw new Error("GitHub refused the draft pull request");
  }
  console.log(`Opened the draft pull request: ${pr.html_url}`);
  output({ number: pr.number, url: pr.html_url });
}

/** `--name value` pairs, as camelCase keys. */
function options(args) {
  const found = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith("--") || args[i + 1] === undefined) {
      throw new Error("options come as --name value pairs");
    }
    found[args[i].slice(2).replace(/-(.)/g, (_, c) => c.toUpperCase())] = args[i + 1];
  }
  return found;
}

function main([command, ...args]) {
  const commands = { push, "open-pr": openPr };
  if (!Object.hasOwn(commands, command)) throw new Error("expected push or open-pr");
  commands[command](options(args));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    const done = process.argv[2] === "push" ? "Nothing was pushed" : "No pull request was opened";
    console.error(
      `::error title=Implement publish refused::${done}: ${String(e.message).split("\n")[0]}.`,
    );
    process.exitCode = 1;
  }
}
