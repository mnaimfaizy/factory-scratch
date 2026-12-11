#!/usr/bin/env node
/**
 * Trusted writes of the issue-triggered plan Stage (ADR 0026):
 *
 *   publish   post the plan or questions under the marker Implement reads,
 *             then update the issue's triage labels
 *   status    the run's one status comment: `status start`, and
 *             `status finish` with the outcome
 *
 * The result is the agent's text: data, published with no mention that can ping
 * anyone and no HTML comment that could pose as a marker. Nothing of it reaches
 * the log. GitHub is reached through `gh`, with the job token, so the comments
 * are github-actions[bot]'s.
 *
 * Reads GITHUB_REPOSITORY, and for `status start` GITHUB_OUTPUT.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The most a published plan holds. Past any of these, nothing is published. */
export const CAPS = Object.freeze({
  bytes: 256 * 1024,
  characters: 60_000,
  lines: 2000,
  /** The whole comment, which GitHub caps at 65536 characters. */
  comment: 65_536,
});

/** Why nothing is published, in the kit's own words: never the agent's. */
export class Unpublishable extends Error {}

const HEADING = /^## Agent plan(?:: (questions))?[ \t]*$/;
const QUESTIONS_MARKER = "<!-- agent-kit-plan-questions -->";
/** Any control character but a tab, a line feed and a carriage return. */
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * The plan `data` holds, from its heading on, with plain line ends. The shape is
 * the one cli/src/stage/plan.mjs `invalid` holds, and the caps are this step's.
 * @param {Buffer} data
 * @returns {string}
 */
export function parsePlan(data) {
  if (data.length > CAPS.bytes) {
    throw new Unpublishable(`the result is over the size cap of ${CAPS.bytes / 1024} KiB`);
  }
  const bad = (what) => {
    throw new Unpublishable(`the result is not a plan: ${what}`);
  };
  let text;
  try {
    // A leading byte order mark is dropped by the decoder.
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    bad("it is not UTF-8");
  }
  if (CONTROL.test(text)) bad("it holds a control character");
  // A lone carriage return is a line end to GitHub, so it counts as one.
  const all = text.split(/\r\n|\r|\n/);
  const first = all.findIndex((line) => line.trim() !== "");
  if (first === -1 || !HEADING.test(all[first]))
    bad("its first line is not a plan or questions heading");
  const lines = all.slice(first);
  while (lines.at(-1).trim() === "") lines.pop();
  if (lines.length < 2) bad("nothing follows its heading");
  if (lines.length > CAPS.lines) {
    throw new Unpublishable(`the plan is over the cap of ${CAPS.lines} lines`);
  }
  const plan = `${lines.join("\n")}\n`;
  if (plan.length > CAPS.characters) {
    throw new Unpublishable(`the plan is over the cap of ${CAPS.characters} characters`);
  }
  return plan;
}

/** Agent text that cannot ping anyone or hide in an HTML comment. */
const neutralised = (text) => text.replace(/@(?=[A-Za-z0-9])/g, "@​").replace(/<!--/g, "&lt;!--");

/** The plan comment: the marker the kit writes, then the plan. */
export function planComment(plan, marker) {
  const body = `${marker}\n\n${neutralised(plan)}`;
  if (body.length > CAPS.comment) {
    throw new Unpublishable(`the plan comment would be over ${CAPS.comment} characters`);
  }
  return body;
}

function publish(args) {
  const issue = numberOf(args, "issue");
  const marker = option(args, "marker");
  if (/[\r\n]/.test(marker)) throw new Error("--marker must be one line");
  if (marker === QUESTIONS_MARKER) throw new Error("--marker is reserved for questions");
  const file = option(args, "result");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Unpublishable("there is no result file");
  if (stat.size > CAPS.bytes) {
    throw new Unpublishable(`the result is over the size cap of ${CAPS.bytes / 1024} KiB`);
  }
  const result = parsePlan(readFileSync(file));
  const asksQuestions = Boolean(HEADING.exec(result.split("\n", 1)[0])[1]);
  const kind = asksQuestions ? "questions" : "plan";
  const body = planComment(result, asksQuestions ? QUESTIONS_MARKER : marker);
  const needsTriage = given(args, "needs-triage");
  const needsInfo = given(args, "needs-info");
  const ready = given(args, "ready-for-agent");
  const protectedLabels = [
    given(args, "ready-for-human", "ready-for-human"),
    given(args, "wontfix", "wontfix"),
  ]
    .filter(Boolean)
    .map(foldLabel);
  const configured = [needsTriage, needsInfo, ready].filter(Boolean).map(foldLabel);
  if (
    new Set(configured).size !== configured.length ||
    configured.some((label) => protectedLabels.includes(label))
  ) {
    throw new Unpublishable(
      "the triage label inputs must name distinct labels outside the human-controlled states",
    );
  }
  const path = `repos/${repository()}/issues/${issue}`;
  try {
    api(`${path}/comments`, "POST", { body });
  } catch {
    throw new Error("GitHub could not post the comment. Check the job token's issue access.");
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `kind=${kind}\n`);
  console.log(asksQuestions ? "Planner questions published." : "Plan comment published.");
  try {
    updateTriage(path, {
      add: asksQuestions ? needsInfo : ready,
      remove: [needsTriage, asksQuestions ? ready : needsInfo],
      protectedLabels,
    });
  } catch {
    console.log(
      "::error title=Triage labels not updated::The comment is on the issue. Check the label configuration and the job token's issue access.",
    );
    process.exitCode = 1;
  }
}

const foldLabel = (label) => label.toLowerCase();

function updateTriage(path, { add, remove, protectedLabels }) {
  if (!add && !remove.some(Boolean)) return;
  const { labels } = api(path);
  const current = new Map(labels.map(({ name }) => [foldLabel(name), name]));
  if (protectedLabels.some((label) => current.has(label))) return;

  if (add && !current.has(foldLabel(add))) {
    const updated = api(`${path}/labels`, "POST", { labels: [add] });
    if (!updated.some(({ name }) => foldLabel(name) === foldLabel(add))) {
      throw new Error("GitHub did not apply the requested label");
    }
  }
  for (const label of remove.filter(Boolean)) {
    const name = current.get(foldLabel(label));
    if (!name) continue;
    try {
      api(`${path}/labels/${encodeURIComponent(name)}`, "DELETE");
    } catch (error) {
      if (!/\(HTTP 404\)/.test(error.stderr ?? "")) throw error;
    }
  }
}

/** What the status comment says at the end. */
function outcome({ published, code, kind }) {
  if (published === "failure" && kind)
    return "comment published. The triage label update failed. See the run.";
  if (kind === "questions") return "waiting for maintainer answers. See the questions comment.";
  if (published === "success") return "completed. See the plan comment.";
  if (published === "failure") return "failed: the plan could not be published. See the run.";
  if (code === "3") {
    return "stopped at a limit before it completed; nothing was published. See the run.";
  }
  return "failed: nothing was published. See the run.";
}

/** An option's value written `--name=value`, which may be empty. */
const given = (args, name, fallback = "") =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

/**
 * The run's one status comment (ADR 0026): the kit writes every word of it,
 * and nothing reads it. A comment that cannot be written fails nothing.
 */
function status([step, ...args]) {
  const harness = option(args, "harness");
  if (!/^(claude-code|codex|gemini|antigravity|opencode|cursor)$/.test(harness)) {
    throw new Error("--harness is not a known harness");
  }
  const runUrl = option(args, "run-url");
  if (!/^https:\/\/[A-Za-z0-9.-]+\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(runUrl)) {
    throw new Error("--run-url is not a workflow run's url");
  }
  const slug = repository();
  const body = (state) =>
    `**Agent-kit plan** · harness \`${harness}\` · [run](${runUrl})\n\nStatus: ${state}`;
  if (step === "start") {
    const path = `repos/${slug}/issues/${numberOf(args, "issue")}/comments`;
    try {
      const { id } = api(path, "POST", { body: body("running.") });
      appendFileSync(process.env.GITHUB_OUTPUT, `comment_id=${Number(id)}\n`);
    } catch {
      console.log(
        "::notice title=No status comment::The status comment could not be posted; the plan goes on.",
      );
    }
  } else if (step === "finish") {
    const id = numberOf(args, "comment");
    const state = outcome({
      published: given(args, "published"),
      code: given(args, "stage-code"),
      kind: given(args, "kind"),
    });
    try {
      api(`repos/${slug}/issues/comments/${id}`, "PATCH", { body: body(state) });
    } catch {
      console.log(
        "::notice title=Status comment not updated::The status comment could not be edited to the outcome.",
      );
    }
  } else {
    throw new Error("usage: status start|finish");
  }
}

/** Send request bodies on stdin so they never appear in command arguments. */
function api(path, method = "GET", body) {
  const args = ["api", "-X", method, path];
  if (body !== undefined) args.push("--input", "-");
  const output = execFileSync("gh", args, { encoding: "utf8", input: JSON.stringify(body) });
  return output ? JSON.parse(output) : null;
}

function repository() {
  const slug = process.env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Error("GITHUB_REPOSITORY is not set");
  return slug;
}

function option(args, name) {
  const at = args.indexOf(`--${name}`);
  const value = at === -1 ? undefined : args[at + 1];
  if (!value) throw new Error(`missing --${name}`);
  return value;
}

function numberOf(args, name) {
  const value = option(args, name);
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`--${name} must be a number`);
  return Number(value);
}

function main([command, ...args]) {
  switch (command) {
    case "publish":
      try {
        publish(args);
      } catch (e) {
        const why = e instanceof Unpublishable ? `${e.message}. Nothing was published.` : e.message;
        console.log(`::error title=Plan not published::${why.replace(/\s+/g, " ")}`);
        process.exitCode = 1;
      }
      break;
    case "status":
      status(args);
      break;
    default:
      throw new Error(`unknown command: ${command ?? "(none)"}`);
  }
}

/** Run as a script, also through a symlinked path (macOS's /var is one). */
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2));
}
