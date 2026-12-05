/**
 * Contract suite for `web.mjs`, the `web` surface's driver (SKILL.md steps 4
 * and 6, ADAPTER.md "The web driver", ADR 0008): it carries out a step
 * sequence the runner wrote, in one browser context per Session, and records a
 * still, the element the step is about, its visible text, the Session and the
 * time at each step, plus a video per Session with `--video`. It asserts
 * nothing: its exit status says only whether every action completed.
 *
 * The sequence checks, the record shape and the missing-Playwright exit run
 * everywhere. The tests that drive a browser need Playwright with Chromium in
 * this repository; they skip without it, and fail instead when
 * `AGENT_KIT_REQUIRE_CHROMIUM=1` says it must be there.
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { WEB_NOTES, findPlaywright } from "./adapter.mjs";
import {
  INK_STYLES,
  KEY_DELAY_MS,
  POINTER_ID,
  REDACT_PAD,
  STEP_KEYS,
  TYPING_BUDGET_MS,
  checkSequence,
  keyDelay,
  loopbackNote,
  main,
  redactedStill,
  runSequence,
  stillShot,
} from "./web.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const adapterDoc = readFileSync(join(HERE, "ADAPTER.md"), "utf8");
const skill = readFileSync(join(HERE, "SKILL.md"), "utf8");
const design = readFileSync(join(HERE, "DESIGN.md"), "utf8");

const PLAYWRIGHT = findPlaywright(ROOT);
const REQUIRED = process.env.AGENT_KIT_REQUIRE_CHROMIUM === "1";
/** Skip a browser test when Chromium is absent, unless the environment says it must be there. */
const NEEDS_CHROMIUM =
  PLAYWRIGHT.chromium || REQUIRED
    ? false
    : "Playwright with Chromium is not installed in this repository";

const PASSWORD = "Corr3ct-Horse-Battery";
const EMAIL = "admin@example.test";
const ENV = { QA_A_EMAIL: EMAIL, QA_A_PASSWORD: PASSWORD };

/** Each request the server saw: its path and Cookie header. */
const seen = [];
let server;
let base;
let port;
let sid = 0;
let dir;
/** A second host: the redirect tests assert it never sees a request. */
let other;
let otherBase;
const otherSeen = [];
/** What `/shadow` and `/shout` show, set by the test that drives them. */
let shownValue = "";

const page = (body, head = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${head}</head><body>${body}</body></html>`;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      seen.push({ path: url.pathname, cookie: req.headers.cookie ?? null });
      const html = (text, headers = {}) => {
        res.writeHead(200, { "content-type": "text/html", ...headers });
        res.end(page(text));
      };
      if (url.pathname === "/set") {
        sid += 1;
        return html("<h1>Cookie set</h1>", {
          "set-cookie": `sid=session-${sid}-abcdef; Path=/; HttpOnly`,
        });
      }
      if (url.pathname === "/who") {
        const has = /(?:^|; )sid=/.test(req.headers.cookie ?? "");
        return html(`<h1>Who</h1><p id="who">${has ? "signed in" : "nobody"}</p>`);
      }
      if (url.pathname === "/users")
        return html('<label>Username <input name="username"></label><a href="/admin">Admin</a>');
      if (url.pathname === "/admin") return html("<h1>Admin</h1>");
      if (url.pathname === "/sign-in")
        return html(
          '<form method="post" action="/login">' +
            '<label>Email <input name="email"></label>' +
            '<label>Password <input name="password" type="password"></label>' +
            '<label>Note <input name="note"></label>' +
            '<label>Hidden <input name="hidden" type="password"></label>' +
            "<button>Sign in</button></form>",
        );
      if (url.pathname === "/login") {
        res.writeHead(303, { location: "/welcome" });
        return res.end();
      }
      if (url.pathname === "/welcome") return html('<h1>Welcome</h1><p role="status">Hello</p>');
      if (url.pathname === "/toast")
        return html(
          "<button onclick=\"setTimeout(() => { const d = document.createElement('p'); " +
            "d.setAttribute('role', 'status'); d.textContent = 'Saved the profile'; " +
            'document.body.append(d); }, 400)">Save</button>',
        );
      if (url.pathname === "/bounce302") {
        res.writeHead(302, { location: `${otherBase}/landed` });
        return res.end();
      }
      if (url.pathname === "/hop") {
        res.writeHead(302, { location: "/bounce302" });
        return res.end();
      }
      if (url.pathname === "/login307") {
        res.writeHead(307, { location: `${otherBase}/steal` });
        return res.end();
      }
      if (url.pathname === "/mask") {
        // A page style that turns masking off, and a re-render that replaces the field.
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(
          page(
            '<label>Nick <input id="n"></label><script>' +
              "document.getElementById('n').addEventListener('input', (e) => {" +
              "  const fresh = document.createElement('input'); fresh.id = 'n'; fresh.value = location.search === '?lower' ? e.target.value.toLowerCase() : e.target.value;" +
              "  e.target.replaceWith(fresh);" +
              "  setTimeout(() => { const p = document.createElement('p'); p.setAttribute('role', 'status');" +
              "    p.textContent = getComputedStyle(document.getElementById('n')).webkitTextSecurity;" +
              "    document.body.append(p); }, 500);" +
              "}, { once: true });</script>",
            "<style>input { -webkit-text-security: none !important; }</style>",
          ),
        );
      }
      if (url.pathname === "/popup-form")
        return html(
          `<form method="post" action="${otherBase}/popup-steal" target="_blank">` +
            '<label>Password <input name="password" type="password"></label>' +
            "<button>Open</button></form>" +
            `<a href="${otherBase}/popup-link" target="_blank">New tab</a>`,
        );
      if (url.pathname === "/shadow")
        return html(
          `<sign-in-badge data-who="${shownValue}"></sign-in-badge><script>` +
            "customElements.define('sign-in-badge', class extends HTMLElement { connectedCallback() {" +
            "  const root = this.attachShadow({ mode: 'open' });" +
            "  root.innerHTML = '<p>Signed in as ' + this.dataset.who + '</p>';" +
            "  this.removeAttribute('data-who'); } });" +
            "</script>",
        );
      if (url.pathname === "/shout")
        return html(
          `<p style="text-transform: uppercase">Contact: ${shownValue.toLowerCase()}</p>`,
        );
      if (url.pathname === "/framed")
        return html(`<h1>Framed</h1><iframe src="${otherBase}/embedded"></iframe>`);
      if (url.pathname === "/late")
        return html(
          `<button onclick="setTimeout(() => window.open('${otherBase}/late-popup'), 50)">Later</button>`,
        );
      if (url.pathname === "/post-form")
        return html(
          '<form method="post" action="/login307">' +
            '<label>Password <input name="password" type="password"></label>' +
            "<button>Send</button></form>",
        );
      if (url.pathname === "/away") return html(`<a href="http://localhost:${port}/who">Leave</a>`);
      if (url.pathname === "/rate-limit-429") {
        res.writeHead(429, { "content-type": "text/html", "retry-after": "30" });
        return res.end(page("<p>Too many attempts: secret rate limit body</p>"));
      }
      if (url.pathname === "/rate-limit-503-retry") {
        res.writeHead(503, { "content-type": "text/html", "retry-after": "45" });
        return res.end(page("<p>Busy: service unavailable body</p>"));
      }
      if (url.pathname === "/rate-limit-503-plain") {
        res.writeHead(503, { "content-type": "text/html" });
        return res.end(page("<p>Plain 503 body</p>"));
      }
      if (url.pathname === "/rate-limit-fetch")
        return html(
          "<button onclick=\"fetch('/rate-limit-429?from=btn', { method: 'POST' })\">Trigger</button>",
        );
      if (url.pathname === "/keys")
        // Counts each field's key and input events, and whether the email field was
        // masked when its value arrived, for the typing tests.
        return html(
          '<label>Note <input id="note" value="old text"></label><label>Email <input id="email"></label>' +
            '<p role="status" id="r"></p><script>' +
            "const seen = { note: { keys: 0, inputs: 0 }, email: { keys: 0, inputs: 0, masked: [] } };" +
            "const show = () => { document.getElementById('r').textContent =" +
            "  `note ${seen.note.keys} keys ${seen.note.inputs} inputs [${document.getElementById('note').value}]; ` +" +
            "  `email ${seen.email.keys} keys ${seen.email.inputs} inputs ${seen.email.masked.join(',')}`; };" +
            "for (const id of ['note', 'email']) { const field = document.getElementById(id);" +
            "  field.addEventListener('keydown', () => { seen[id].keys += 1; show(); });" +
            "  field.addEventListener('input', () => { seen[id].inputs += 1;" +
            "    if (id === 'email') seen.email.masked.push(getComputedStyle(field).webkitTextSecurity);" +
            "    show(); }); }</script>",
        );
      if (url.pathname === "/odd")
        // A form an Enter would submit, a textarea counting its keys, and a read-only field.
        return html(
          '<form id="f"><label>Story <textarea id="story"></textarea></label>' +
            '<label>Fixed <input id="fixed" readonly value="kept"></label>' +
            '<button>Send</button></form><p role="status" id="r"></p><script>' +
            "let keys = 0, sent = 0; const story = document.getElementById('story');" +
            "const show = () => { document.getElementById('r').textContent =" +
            "  `story ${keys} keys, sent ${sent}, [${story.value.replace(/\\n/g, '|')}]`; };" +
            "story.addEventListener('keydown', () => { keys += 1; show(); });" +
            "story.addEventListener('input', show);" +
            "document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); sent += 1; show(); });" +
            "</script>",
        );
      if (url.pathname === "/pointer")
        // A button that says, when clicked, whether the pointer marker sits on it, and a
        // line that says whether the marker is in the page now.
        return html(
          '<button id="aim" style="position: absolute; left: 900px; top: 500px">Aim</button>' +
            '<p id="shot">no click</p><p id="drawn">pointer absent</p><script>' +
            `const id = ${JSON.stringify(POINTER_ID)};` +
            "const aim = document.getElementById('aim');" +
            "aim.addEventListener('click', () => { const marker = document.getElementById(id);" +
            "  let said = 'clicked with no pointer';" +
            "  if (marker) { const m = marker.getBoundingClientRect(), b = aim.getBoundingClientRect();" +
            "    const on = Math.abs(m.left + m.width / 2 - (b.left + b.width / 2)) <= 4 &&" +
            "      Math.abs(m.top + m.height / 2 - (b.top + b.height / 2)) <= 4;" +
            "    said = on ? 'clicked with the pointer on target' : 'clicked with the pointer elsewhere'; }" +
            "  document.getElementById('shot').textContent = said; });" +
            "const drawn = () => { document.getElementById('drawn').textContent =" +
            "  document.getElementById(id) ? 'pointer shown' : 'pointer absent'; };" +
            "new MutationObserver(drawn).observe(document.documentElement, { childList: true });" +
            "</script>",
        );
      if (url.pathname.startsWith("/redact/")) {
        const name = url.pathname.slice("/redact/".length);
        return html(redactPages()[name] ?? "<p>no such page</p>");
      }
      if (url.pathname === "/slow-font.woff2") return; // never answers: the font stays loading
      html("<h1>Home</h1>");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  other = createServer((req, res) => {
    otherSeen.push(req.url);
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/redact-embedded")
      return res.end(page(`<span style="color:${MAGENTA}">${EMAIL}</span>`));
    res.end(page("<h1>Other host</h1>"));
  });
  await new Promise((done) => other.listen(0, "127.0.0.1", done));
  otherBase = `http://localhost:${other.address().port}`;
  dir = mkdtempSync(join(tmpdir(), "web-driver-"));
});

after(async () => {
  server.closeAllConnections();
  server.close();
  other.close();
  await measurer?.browser.close();
  rmSync(dir, { recursive: true, force: true });
});

let runs = 0;
/** Writes a sequence and runs the driver on it, in-process, loading Playwright from this repository. */
async function drive(actions, { env = ENV, video = false, cwd = ROOT, extra = [] } = {}) {
  runs += 1;
  const file = join(dir, `seq-${runs}.json`);
  const out = join(dir, `out-${runs}`);
  writeFileSync(file, JSON.stringify(Array.isArray(actions) ? { actions: inA(actions) } : actions));
  const argv = ["run", file, "--base", base, "--out", out, ...(video ? ["--video"] : []), ...extra];
  const { code, out: stdout } = await main(argv, { env, cwd });
  let summary = null;
  try {
    summary = JSON.parse(stdout);
  } catch {
    // usage text
  }
  const stepsFile = join(out, "steps.json");
  const steps = existsSync(stepsFile) ? JSON.parse(readFileSync(stepsFile, "utf8")) : null;
  return { code, stdout, summary, out, steps };
}

/** Every file the driver wrote, as text, for a search. */
const allText = (out) =>
  existsSync(out)
    ? readdirSync(out, { recursive: true })
        .map((f) => join(out, String(f)))
        .filter((f) => !f.endsWith(".png") && !f.endsWith(".webm") && existsSync(f))
        .map((f) => {
          try {
            return readFileSync(f, "utf8");
          } catch {
            return "";
          }
        })
        .join("\n")
    : "";

// ── The sequence is checked before anything runs ───────────────────────────

/** Gives each action Session A unless it names one: the tests below are about other fields. */
const inA = (actions) =>
  actions.map((a) => (isObject(a) && !("session" in a) ? { session: "A", ...a } : a));
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ok = (actions, env = ENV) => checkSequence({ actions: inA(actions) }, env);

test("every action names its Session", () => {
  assert.match(
    checkSequence({ actions: [{ goto: "/" }] }, {}).join("\n"),
    /action 1: session must name the action's Session/,
  );
});

test("a well-formed sequence of every action reads with no problems", () => {
  assert.deepEqual(
    ok([
      { session: "A", goto: "/sign-in" },
      { session: "A", fill: { label: "Email" }, value: "{{env:QA_A_EMAIL}}" },
      { session: "A", fill: { label: "Password" }, value: "{{env:QA_A_PASSWORD}}" },
      { session: "A", fill: { label: "Note", exact: true }, value: "a plain note" },
      { session: "A", click: { role: "button", name: "Sign in" } },
      { session: "A", press: "Enter" },
      { session: "A", wait: { text: "Welcome" }, timeoutMs: 2000 },
      { session: "A", step: "Signed in", subject: { role: "status" }, timeoutMs: 3000 },
      { session: "B", step: "B sees the home page" },
    ]),
    [],
  );
});

test("an unknown key in the file or an action is refused, as http.mjs refuses one", () => {
  assert.match(
    checkSequence({ actions: [{ session: "A", goto: "/" }], extra: 1 }, {}).join("\n"),
    /unknown key "extra"/,
  );
  assert.match(ok([{ goto: "/", wait: { text: "x" } }]).join("\n"), /exactly one action/);
  assert.match(ok([{ goto: "/", selector: "#x" }]).join("\n"), /unknown key "selector"/);
  assert.match(ok([{ click: { css: "#x" } }]).join("\n"), /click: unknown key "css"/);
  assert.match(ok([{ step: "x", timeoutMs: 100 }]).join("\n"), /timeoutMs.*subject/);
});

test("a path to another host, or one that is not a path, is refused", () => {
  for (const path of [
    "https://evil.example/",
    "//evil.example/",
    "/\\evil.example",
    "evil",
    "/a b",
  ])
    assert.match(ok([{ goto: path }]).join("\n"), /action 1: goto/, path);
  assert.deepEqual(ok([{ goto: "/users?page=2#top" }]), []);
});

test("a sign-in value written inline is refused, and the problem never names the value", () => {
  const problems = [
    ...ok([{ fill: { label: "Password" }, value: PASSWORD }]),
    ...ok([{ fill: { label: "Email" }, value: EMAIL }]),
    ...ok([{ step: `typed ${PASSWORD}` }]),
    ...ok([{ fill: { label: "Note" }, value: encodeURIComponent(PASSWORD) }]),
    // A value the sequence fills is refused in any case.
    ...ok([
      { fill: { label: "Email" }, value: "{{env:QA_A_EMAIL}}" },
      { step: `Signed in as ${EMAIL.toUpperCase()}` },
    ]),
    ...ok([
      { fill: { label: "Password" }, value: "{{env:QA_A_PASSWORD}}" },
      { fill: { label: "Note" }, value: PASSWORD.toLowerCase() },
    ]),
  ];
  assert.equal(problems.length >= 6, true, problems.join("\n"));
  for (const problem of problems.slice(-2)) assert.match(problem, /holds the value of QA_A_/);
  assert.ok(!problems.join("\n").includes(PASSWORD));
  assert.ok(!problems.join("\n").includes(EMAIL));
  // A field named like a secret needs a placeholder, whatever the literal.
  assert.match(
    ok([{ fill: { label: "One-time code" }, value: "123456" }]).join("\n"),
    /names a secret; give it as \{\{env:QA_…\}\}/,
  );
  // A token shape anywhere.
  assert.match(
    ok([{ fill: { label: "Note" }, value: `eyJhbGciOi.${"x".repeat(10)}.sig` }]).join("\n"),
    /looks like a JWT/,
  );
  // A secret-named query parameter in a path.
  assert.match(ok([{ goto: "/reset?token=abc123" }]).join("\n"), /names a secret/);
});

test("a common word in an unrelated QA_ variable never refuses a label or caption", () => {
  const env = { ...ENV, QA_X: "admin", QA_B_NAME: "Alice" };
  assert.deepEqual(
    ok(
      [
        { goto: "/" },
        { click: { role: "link", name: "Admin" } },
        { step: "Alice sees the order" },
        { step: "the admin page" },
      ],
      env,
    ),
    [],
  );
  // A sign-in variable's value is still refused as written, filled or not.
  assert.match(
    ok([{ step: `typed ${PASSWORD}` }], { QA_B_PASSWORD: PASSWORD }).join("\n"),
    /holds the value of QA_B_PASSWORD inline/,
  );
  // A value the sequence fills is refused in any case.
  assert.match(
    ok(
      [{ fill: { label: "Name" }, value: "{{env:QA_B_NAME}}" }, { step: "ALICE signed in" }],
      env,
    ).join("\n"),
    /holds the value of QA_B_NAME inline/,
  );
});

test("a sign-in value written in place of its placeholder is refused in any case", () => {
  // No placeholder names QA_A_EMAIL, so nothing would mask or withhold it at run time.
  assert.match(
    ok([{ fill: { label: "Email" }, value: "ada@example.test" }], {
      QA_A_EMAIL: "Ada@Example.test",
    }).join("\n"),
    /holds the value of QA_A_EMAIL inline/,
  );
});

test("a variable is a sign-in one only by a whole word of its name", () => {
  const env = { QA_SHIPPING_CITY: "London", QA_FOOTPRINT: "Small-Footprint" };
  assert.deepEqual(ok([{ step: "London is shown" }, { step: "small-footprint chosen" }], env), []);
});

test("a username is looked for only as written", () => {
  const env = { QA_A_USERNAME: "admin" };
  assert.deepEqual(
    ok([{ click: { role: "link", name: "Admin" } }, { step: "the admin page" }], env),
    [],
  );
  assert.deepEqual(ok([{ step: "Admin is shown" }], env), []);
  assert.match(
    ok([{ fill: { label: "Username" }, value: "admin" }], env).join("\n"),
    /value of QA_A_USERNAME inline/,
  );
  assert.match(ok([{ goto: "/sign-in?user=admin" }], env).join("\n"), /QA_A_USERNAME inline/);
  // Filled through its placeholder, as a sign-in does, it is still looked for only as written.
  const signIn = [
    { session: "A", fill: { label: "Username" }, value: "{{env:QA_A_USERNAME}}" },
    { session: "A", click: { role: "link", name: "Admin" } },
  ];
  assert.deepEqual(checkSequence({ actions: signIn }, env), []);
});

test("a secret or email word in a username's name keeps it any-case", () => {
  const env = { QA_A_LOGIN_PASSWORD: "Hunter2!x", QA_A_USER_EMAIL: "Ada@Example.test" };
  assert.match(
    ok([{ step: "type hunter2!x then submit" }], env).join("\n"),
    /value of QA_A_LOGIN_PASSWORD inline/,
  );
  assert.match(
    ok([{ fill: { label: "Note" }, value: "pw: Hunter2!x" }], env).join("\n"),
    /value of QA_A_LOGIN_PASSWORD inline/,
  );
  assert.match(
    ok([{ step: "ADA@EXAMPLE.TEST is shown" }], env).join("\n"),
    /value of QA_A_USER_EMAIL inline/,
  );
});

test(
  "a filled value named both a username and a secret or email is looked for, and redacted, in any case",
  { skip: NEEDS_CHROMIUM },
  async () => {
    shownValue = "ada@example.test";
    const { code, steps, stdout } = await drive(
      [
        { session: "A", goto: "/sign-in" },
        { session: "A", fill: { label: "Note" }, value: "{{env:QA_A_USER_EMAIL}}" },
        { session: "A", fill: { label: "Email" }, value: "{{env:QA_A_LOGIN_PASSWORD}}" },
        { session: "A", step: "Filled" },
        { session: "A", goto: "/shout" },
        { session: "A", step: "Shouted" },
      ],
      { env: { QA_A_USER_EMAIL: "ada@example.test", QA_A_LOGIN_PASSWORD: "Hunter2!x" } },
    );
    shownValue = "";
    assert.equal(code, 0, stdout);
    const [filled, shouted] = steps.steps;
    assert.match(filled.withheld, /a field holds a sign-in value/);
    assert.ok(shouted.still, "shown in capitals, it is found and redacted, not missed");
    assert.equal(shouted.withheld, null);
    assert.deepEqual(shouted.masked, ["QA_A_USER_EMAIL"]);
  },
);

test(
  "a filled username does not withhold a still where the page shows it in another case",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, steps, stdout } = await drive(
      [
        { session: "A", goto: "/users" },
        { session: "A", fill: { label: "Username" }, value: "{{env:QA_A_USERNAME}}" },
        { session: "A", click: { role: "link", name: "Admin" } },
        { session: "A", step: "The admin page" },
      ],
      { env: { QA_A_USERNAME: "admin" } },
    );
    assert.equal(code, 0, stdout);
    const [shown] = steps.steps;
    assert.equal(shown.withheld, null);
    assert.ok(shown.still);
  },
);

test("a placeholder must name a set QA_ variable, and goes only in a fill's value", () => {
  assert.match(
    ok([{ fill: { label: "x" }, value: "{{env:HOME}}" }]).join("\n"),
    /only QA_ variables/,
  );
  assert.match(ok([{ fill: { label: "x" }, value: "{{env:QA_NOPE}}" }]).join("\n"), /not set/);
  assert.match(ok([{ goto: "/{{env:QA_A_EMAIL}}" }]).join("\n"), /only in a fill's value/);
  assert.match(ok([{ step: "{{env:QA_A_EMAIL}}" }]).join("\n"), /only in a fill's value/);
});

test("sessions, keys, targets and bounds are checked", () => {
  assert.match(ok([{ session: "a", goto: "/" }]).join("\n"), /single capital letter/);
  assert.match(ok([{ press: "Enter\n" }]).join("\n"), /press/);
  assert.match(ok([{ wait: { text: "x" }, timeoutMs: 999_999 }]).join("\n"), /timeoutMs/);
  assert.match(ok([{ click: { role: "button", label: "x" } }]).join("\n"), /one of/);
  assert.match(ok([{ click: { label: "x", name: "y" } }]).join("\n"), /name.*role/);
  assert.match(ok([{ step: "" }]).join("\n"), /caption/);
  assert.match(checkSequence({ actions: [] }, {}).join("\n"), /one or more/);
});

test("a refused sequence exits 1 with its problems, and nothing runs or is written", async () => {
  const { code, summary, out } = await drive([
    { goto: "https://evil.example/" },
    { fill: { label: "Password" }, value: PASSWORD },
  ]);
  assert.equal(code, 1);
  assert.equal(summary.completed, false);
  assert.ok(summary.problems.length >= 2);
  assert.ok(!JSON.stringify(summary).includes(PASSWORD));
  assert.equal(existsSync(out), false);
});

test("usage errors exit 2", async () => {
  for (const argv of [
    [],
    ["run"],
    ["run", "x.json", "--base", "http://127.0.0.1:1"],
    ["run", "x.json", "--out", "o"],
    ["run", "x.json", "--base", "http://127.0.0.1:1/app", "--out", "o"],
    ["run", "x.json", "--base", "ftp://127.0.0.1", "--out", "o"],
    ["run", "x.json", "--base", "http://u:p@127.0.0.1", "--out", "o"],
    ["run", "x.json", "--base", "http://127.0.0.1", "--out", "o", "--log", "x"],
  ])
    assert.equal((await main(argv, { env: {}, cwd: ROOT })).code, 2, argv.join(" "));
});

test("with Playwright missing, the driver exits 2 naming what to install, and runs nothing", async () => {
  const empty = mkdtempSync(join(tmpdir(), "no-playwright-"));
  try {
    const { code, stdout, out } = await drive([{ goto: "/" }], { cwd: empty });
    assert.equal(code, 2);
    assert.match(stdout, /npm install --save-dev playwright/);
    assert.match(stdout, /npx playwright install chromium/);
    assert.match(stdout, /harness's browser/);
    assert.equal(existsSync(out), false);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("the step record's keys are the documented ones", () => {
  assert.deepEqual(STEP_KEYS, [
    "session",
    "index",
    "caption",
    "still",
    "subject",
    "text",
    "atMs",
    "withheld",
    "masked",
  ]);
  for (const key of STEP_KEYS) assert.ok(adapterDoc.includes(`| \`${key}\``), key);
});

// ── Driving Chromium ────────────────────────────────────────────────────────

test(
  "Chromium is here when AGENT_KIT_REQUIRE_CHROMIUM says it must be",
  { skip: !REQUIRED },
  () => {
    assert.ok(PLAYWRIGHT.chromium, "AGENT_KIT_REQUIRE_CHROMIUM=1, but no Playwright with Chromium");
  },
);

test("two Sessions keep their cookies apart", { skip: NEEDS_CHROMIUM }, async () => {
  seen.length = 0;
  const { code, steps } = await drive([
    { session: "A", goto: "/set" },
    { session: "B", goto: "/who" },
    { session: "A", goto: "/who" },
    { session: "A", step: "A is signed in", subject: { text: "signed in" } },
    { session: "B", goto: "/who" },
    { session: "B", step: "B is nobody", subject: { text: "nobody" } },
  ]);
  assert.equal(code, 0);
  const who = seen.filter((s) => s.path === "/who");
  assert.equal(who.length, 3);
  assert.equal(who[0].cookie, null, "B before A signed in");
  assert.match(who[1].cookie ?? "", /sid=session-/, "A sends its cookie");
  assert.equal(who[2].cookie, null, "B never sends A's cookie");
  assert.deepEqual(
    steps.steps.map((s) => [s.session, s.text]),
    [
      ["A", "signed in"],
      ["B", "nobody"],
    ],
  );
});

test(
  "each step writes a still and one record, and the times rise",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, summary, out, steps } = await drive([
      { goto: "/welcome" },
      { step: "The welcome page" },
      { step: "The status line", subject: { role: "status" } },
      { session: "B", goto: "/" },
      { session: "B", step: "B's home", subject: { role: "heading", name: "Home" } },
    ]);
    assert.equal(code, 0);
    assert.equal(summary.completed, true);
    const records = steps.steps;
    assert.equal(records.length, 3);
    for (const [i, record] of records.entries()) {
      assert.deepEqual(Object.keys(record), STEP_KEYS);
      assert.equal(record.index, i + 1);
      assert.equal(record.withheld, null);
      assert.ok(existsSync(join(out, record.still)), record.still);
      assert.equal(typeof record.atMs, "number");
      if (i) assert.ok(record.atMs > records[i - 1].atMs, "times rise");
    }
    assert.equal(records[0].subject, null);
    assert.equal(records[0].text, null);
    assert.equal(records[1].text, "Hello");
    for (const key of ["x", "y", "width", "height"])
      assert.equal(typeof records[1].subject[key], "number");
    assert.equal(records[2].session, "B");
    assert.equal(records[2].caption, "B's home");
    assert.equal(records[2].still, "step-03-b.png");
  },
);

test(
  "a wait-then-step waits for its subject up to the bound, then takes the still",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, steps } = await drive([
      { goto: "/toast" },
      { click: { role: "button", name: "Save" } },
      { step: "The toast", subject: { role: "status" }, timeoutMs: 5000 },
    ]);
    assert.equal(code, 0);
    assert.equal(steps.steps[0].text, "Saved the profile");
    assert.ok(steps.steps[0].still);
  },
);

test(
  "a subject that never appears exits 1, and the step file keeps the earlier steps",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, summary, steps } = await drive([
      { goto: "/" },
      { step: "Home" },
      { step: "A toast that never comes", subject: { role: "status" }, timeoutMs: 300 },
      { step: "Never reached" },
    ]);
    assert.equal(code, 1);
    assert.equal(summary.completed, false);
    assert.equal(summary.error.action, 3);
    assert.deepEqual(
      steps.steps.map((s) => s.caption),
      ["Home"],
    );
  },
);

test(
  "a navigation off the checked address does not complete",
  { skip: NEEDS_CHROMIUM },
  async () => {
    seen.length = 0;
    const { code, summary } = await drive([{ goto: "/away" }, { click: { text: "Leave" } }]);
    assert.equal(code, 1);
    assert.match(summary.error.why, /left the checked address/);
    assert.equal(
      seen.filter((s) => s.path === "/who").length,
      0,
      "the other host was never reached",
    );
  },
);

test(
  "a redirect off the checked address is stopped before the request leaves",
  { skip: NEEDS_CHROMIUM },
  async () => {
    otherSeen.length = 0;
    for (const path of ["/bounce302", "/hop"]) {
      const { code, summary } = await drive([{ session: "A", goto: path }]);
      assert.equal(code, 1, path);
      assert.match(summary.error.why, /left the checked address/, path);
    }
    // A 307 after a sign-in POST would carry the form, password included, to the other host.
    const posted = await drive([
      { session: "A", goto: "/post-form" },
      { session: "A", fill: { label: "Password" }, value: "{{env:QA_A_PASSWORD}}" },
      { session: "A", click: { role: "button", name: "Send" } },
    ]);
    assert.equal(posted.code, 1);
    assert.match(posted.summary.error.why, /left the checked address/);
    assert.deepEqual(otherSeen, [], "the other host never saw a request");
  },
);

test(
  "a sign-in value that appears while a still is taken drops the still, and no file is written",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const out = mkdtempSync(join(tmpdir(), "web-recheck-"));
    try {
      const sequence = {
        actions: [
          { session: "A", goto: "/sign-in" },
          { session: "A", fill: { label: "Note" }, value: "{{env:QA_A_EMAIL}}" },
          { session: "A", fill: { label: "Note" }, value: "" },
          { session: "A", step: "Shown during the still" },
        ],
      };
      // A script that renders the email just as the still is taken, after the first check.
      const screenshot = async (pageHandle) => {
        const png = await pageHandle.screenshot();
        await pageHandle.evaluate((text) => {
          document.body.append(Object.assign(document.createElement("p"), { textContent: text }));
        }, EMAIL);
        return png;
      };
      const result = await runSequence(sequence, {
        base,
        env: ENV,
        out,
        video: false,
        playwright: PLAYWRIGHT.module,
        screenshot,
      });
      assert.equal(result.completed, true, JSON.stringify(result.error));
      const [during] = result.steps;
      assert.equal(during.still, null);
      assert.match(during.withheld, /sign-in value is on the screen/);
      assert.deepEqual(during.masked, []);
      assert.deepEqual(
        readdirSync(out).filter((f) => f.endsWith(".png")),
        [],
        "nothing was written",
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
);

test(
  "a field filled from a sign-in value stays masked over page styles and a re-render",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, steps, stdout } = await drive([
      { session: "A", goto: "/mask" },
      { session: "A", fill: { label: "Nick" }, value: "{{env:QA_A_EMAIL}}" },
      { session: "A", step: "Masked", subject: { role: "status" }, timeoutMs: 3000 },
    ]);
    assert.equal(code, 0, stdout);
    assert.equal(steps.steps[0].text, "disc");
  },
);

test(
  "a tab a click opens never sends its first request, and the action does not complete",
  { skip: NEEDS_CHROMIUM },
  async () => {
    otherSeen.length = 0;
    const posted = await drive([
      { session: "A", goto: "/popup-form" },
      { session: "A", step: "The form" },
      { session: "A", fill: { label: "Password" }, value: "{{env:QA_A_PASSWORD}}" },
      { session: "A", click: { role: "button", name: "Open" } },
      { session: "A", step: "Never reached" },
    ]);
    assert.equal(posted.code, 1, posted.stdout);
    assert.equal(posted.summary.completed, false);
    assert.equal(posted.summary.error.action, 4);
    assert.match(posted.summary.error.why, /a tab or window was opened during or after action \d+/);
    assert.deepEqual(posted.steps.error, posted.summary.error, "the step file says why too");
    assert.deepEqual(
      posted.steps.steps.map((s) => s.caption),
      ["The form"],
    );
    const linked = await drive([
      { session: "A", goto: "/popup-form" },
      { session: "A", click: { role: "link", name: "New tab" } },
    ]);
    assert.equal(linked.code, 1);
    assert.match(linked.summary.error.why, /a tab or window was opened during or after action \d+/);
    assert.deepEqual(otherSeen, [], "the other host never saw a request");
  },
);

test(
  "a tab opened after the last action returned still stops the run, named by that action",
  { skip: NEEDS_CHROMIUM },
  async () => {
    otherSeen.length = 0;
    const { code, summary, steps } = await drive([
      { session: "A", goto: "/late" },
      { session: "A", click: { role: "button", name: "Later" } },
    ]);
    assert.equal(code, 1);
    assert.equal(summary.completed, false);
    assert.equal(summary.error.action, 2);
    assert.match(summary.error.why, /a tab or window was opened during or after action 2/);
    assert.deepEqual(steps.error, summary.error);
    assert.deepEqual(otherSeen, []);
  },
);

test(
  "a frame on another host still loads: only a page's own address is guarded",
  { skip: NEEDS_CHROMIUM },
  async () => {
    otherSeen.length = 0;
    const { code, stdout } = await drive([
      { session: "A", goto: "/framed" },
      { session: "A", wait: { role: "heading", name: "Framed" } },
    ]);
    assert.equal(code, 0, stdout);
    // The frame's request may land a moment after the page reports loaded.
    for (let i = 0; i < 20 && !otherSeen.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(otherSeen, ["/embedded"]);
  },
);

test(
  "a field the page lower-cases and re-renders stays masked",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, steps, stdout } = await drive(
      [
        { session: "A", goto: "/mask?lower" },
        { session: "A", fill: { label: "Nick" }, value: "{{env:QA_A_NICK}}" },
        { session: "A", step: "Masked", subject: { role: "status" }, timeoutMs: 3000 },
      ],
      { env: { ...ENV, QA_A_NICK: "Mixed-Case-Nick" } },
    );
    assert.equal(code, 0, stdout);
    assert.equal(steps.steps[0].text, "disc");
  },
);

test(
  "no still while a password field holds a value, and no sign-in value in any file",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, out, steps, stdout } = await drive(
      [
        { goto: "/sign-in" },
        { step: "The empty form" },
        { fill: { label: "Password" }, value: "{{env:QA_A_PASSWORD}}" },
        { step: "Password typed" },
        { fill: { label: "Password" }, value: "" },
        { fill: { label: "Email" }, value: "{{env:QA_A_EMAIL}}" },
        { step: "Email typed", subject: { label: "Email" } },
        { fill: { label: "Password" }, value: "{{env:QA_A_PASSWORD}}" },
        { click: { role: "button", name: "Sign in" } },
        { wait: { role: "heading", name: "Welcome" } },
        { step: "Signed in" },
      ],
      { video: true },
    );
    assert.equal(code, 0, stdout);
    const [empty, typed, email, signedIn] = steps.steps;
    assert.ok(empty.still);
    assert.equal(typed.still, null);
    assert.match(typed.withheld, /password field holds a value/);
    assert.equal(email.still, null);
    assert.match(email.withheld, /sign-in value/);
    assert.ok(signedIn.still);
    assert.equal(signedIn.withheld, null);
    assert.equal(existsSync(join(out, "step-02-a.png")), false);
    assert.equal(email.subject === null, false, "the subject is still recorded");
    const text = allText(out) + stdout;
    assert.ok(!text.includes(PASSWORD));
    assert.ok(!text.includes(EMAIL));
    // Literal text into a password field is refused at run time.
    const literal = await drive([
      { goto: "/sign-in" },
      { fill: { label: "Note" }, value: "fine" },
      { fill: { role: "textbox", name: "Note" }, value: "still fine" },
      { fill: { label: "Hidden" }, value: "letmein-but-literal" },
    ]);
    assert.equal(literal.code, 1);
    assert.match(literal.summary.error.why, /password field/);
  },
);

test(
  "each Session's video is kept with --video, and none without it",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const actions = [
      { session: "A", goto: "/" },
      { session: "A", step: "A" },
      { session: "B", goto: "/who" },
      { session: "B", step: "B" },
    ];
    const recorded = await drive(actions, { video: true });
    assert.equal(recorded.code, 0);
    assert.deepEqual(recorded.summary.videos.sort(), ["video-a.webm", "video-b.webm"]);
    for (const file of ["video-a.webm", "video-b.webm"])
      assert.ok(existsSync(join(recorded.out, file)), file);
    assert.equal(recorded.steps.sessions.A.video, "video-a.webm");
    const plain = await drive(actions);
    assert.equal(plain.code, 0);
    assert.deepEqual(plain.summary.videos, []);
    assert.deepEqual(
      readdirSync(plain.out).filter((f) => f.endsWith(".webm")),
      [],
    );
    assert.equal(plain.steps.sessions.B.video, null);
  },
);

// ── With --video, it looks like a person working ───────────────────────────

const TYPED = "Ada Lovelace";
const TYPING = [
  { session: "A", goto: "/keys" },
  { session: "A", fill: { label: "Note" }, value: TYPED },
  { session: "A", fill: { label: "Email" }, value: "{{env:QA_A_EMAIL}}" },
  { session: "A", step: "Both filled", subject: { role: "status" } },
];
/** What `/keys` saw: each field's key and input events, the note's value, and the email's mask. */
const keysSeen = (text) => {
  const found = /^note (\d+) keys (\d+) inputs \[(.*)\]; email (\d+) keys (\d+) inputs (.*)$/.exec(
    text ?? "",
  );
  assert.ok(found, text);
  const [, noteKeys, noteInputs, note, emailKeys, emailInputs, masked] = found;
  return {
    noteKeys: Number(noteKeys),
    noteInputs: Number(noteInputs),
    note,
    emailKeys: Number(emailKeys),
    emailInputs: Number(emailInputs),
    masked,
  };
};

test(
  "with --video, a literal value is typed key by key, and a sign-in value arrives at once, masked",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, steps, out, stdout } = await drive(TYPING, { video: true });
    assert.equal(code, 0, stdout);
    const [filled] = steps.steps;
    const seen = keysSeen(filled.text);
    assert.equal(seen.noteKeys, TYPED.length, "one key event per character");
    assert.equal(seen.note, TYPED, "the typed value replaces the field's old text");
    assert.equal(seen.emailKeys, 0, "a sign-in value is never typed key by key");
    assert.equal(seen.emailInputs, 1, "it arrives in one go");
    assert.equal(seen.masked, "disc", "and shows dots as it arrives");
    assert.match(filled.withheld, /a field holds a sign-in value/);
    assert.ok(!(allText(out) + stdout).includes(EMAIL));
  },
);

test(
  "without --video, a literal value is filled in one go, as before",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, steps, stdout } = await drive(TYPING);
    assert.equal(code, 0, stdout);
    const seen = keysSeen(steps.steps[0].text);
    assert.equal(seen.noteKeys, 0, "no key events");
    assert.equal(seen.noteInputs, 1);
    assert.equal(seen.note, TYPED);
    assert.equal(seen.emailKeys, 0);
    assert.equal(seen.emailInputs, 1);
    assert.equal(seen.masked, "disc");
  },
);

test(
  "with --video, a value with a line break or off the keyboard is filled in one go",
  { skip: NEEDS_CHROMIUM },
  async () => {
    for (const [value, shown] of [
      ["line one\nline two", "line one|line two"],
      ["café", "café"],
    ]) {
      const { code, steps, stdout } = await drive(
        [
          { session: "A", goto: "/odd" },
          { session: "A", fill: { label: "Story" }, value },
          { session: "A", step: "Filled", subject: { role: "status" } },
        ],
        { video: true },
      );
      assert.equal(code, 0, stdout);
      assert.equal(steps.steps[0].text, `story 0 keys, sent 0, [${shown}]`, "no Enter, no keys");
    }
  },
);

test(
  "with --video, a fill into a read-only field fails as it does without",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const actions = [
      { session: "A", goto: "/odd" },
      { session: "A", fill: { label: "Fixed" }, value: "changed" },
    ];
    for (const video of [false, true]) {
      const { code, summary } = await drive(actions, { video });
      assert.equal(code, 1, `video: ${video}`);
      assert.equal(summary.error.action, 2);
      assert.equal(summary.error.verb, "fill");
    }
  },
);

/** Runs a sequence in-process, noting at each still whether the pointer marker is in the page. */
async function runNotingPointer(actions, video) {
  const out = mkdtempSync(join(tmpdir(), "web-pointer-"));
  const atStills = [];
  const screenshot = async (pageHandle) => {
    atStills.push(
      await pageHandle.evaluate((id) => document.getElementById(id) !== null, POINTER_ID),
    );
    return pageHandle.screenshot();
  };
  try {
    const result = await runSequence(
      { actions },
      { base, env: ENV, out, video, playwright: PLAYWRIGHT.module, screenshot },
    );
    assert.equal(result.completed, true, JSON.stringify(result.error));
    for (const step of result.steps) assert.ok(step.still, step.caption);
    return { steps: result.steps, atStills };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test(
  "with --video, a pointer moves to each click target, and no still shows it",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { steps, atStills } = await runNotingPointer(
      [
        { session: "A", goto: "/pointer" },
        { session: "A", step: "Before the click" },
        { session: "A", click: { role: "button", name: "Aim" } },
        { session: "A", step: "Clicked", subject: { text: "clicked with" } },
        // The still above removed the marker; it is back for the video before this step.
        { session: "A", step: "Restored", subject: { text: "pointer shown" } },
        { session: "B", goto: "/pointer" },
        { session: "B", click: { role: "button", name: "Aim" } },
        { session: "B", step: "B clicked", subject: { text: "clicked with" } },
      ],
      true,
    );
    assert.deepEqual(
      steps.map((s) => s.text),
      [
        null,
        "clicked with the pointer on target",
        "pointer shown",
        "clicked with the pointer on target",
      ],
    );
    assert.deepEqual(atStills, [false, false, false, false], "no still has the pointer");
    // The crop is the page's own: the subject's box is the same as without --video.
    const plain = await runNotingPointer(
      [
        { session: "A", goto: "/pointer" },
        { session: "A", click: { role: "button", name: "Aim" } },
        { session: "A", step: "Clicked", subject: { text: "clicked with" } },
      ],
      false,
    );
    assert.deepEqual(plain.steps[0].subject, steps[1].subject);
  },
);

test("without --video, there is no pointer", { skip: NEEDS_CHROMIUM }, async () => {
  const { steps, atStills } = await runNotingPointer(
    [
      { session: "A", goto: "/pointer" },
      { session: "A", click: { role: "button", name: "Aim" } },
      { session: "A", step: "Clicked", subject: { text: "clicked with" } },
      { session: "A", step: "Never drawn", subject: { text: "pointer absent" } },
    ],
    false,
  );
  assert.deepEqual(
    steps.map((s) => s.text),
    ["clicked with no pointer", "pointer absent"],
  );
  assert.deepEqual(atStills, [false, false]);
});

test("the driver adds no Chromium switch, so Playwright's own `--disable-features` list stands", () => {
  const source = readFileSync(join(HERE, "web.mjs"), "utf8");
  assert.match(source, /chromium\.launch\(\{ headless: true \}\)/);
  assert.doesNotMatch(source, /--disable-features|--enable-features/);
});

// ── The docs ────────────────────────────────────────────────────────────────

test("ADAPTER.md documents the CLI, and words the readiness notes as readiness does", () => {
  const flat = adapterDoc.replace(/\s+/g, " ");
  assert.match(
    flat,
    /node "<skill>\/web\.mjs" run <sequence\.json> --base <address> --out <dir> \[--video\]/,
  );
  for (const note of Object.values(WEB_NOTES)) assert.ok(flat.includes(note), note);
  assert.match(design, /## A driver for the web surface/);
  assert.match(skill.replace(/\s+/g, " "), /`web\.mjs`/);
});

test("ADAPTER.md says what --video adds: typing key by key and a pointer, never in a still", () => {
  const flat = adapterDoc.replace(/\s+/g, " ");
  assert.match(flat, /\*\*With `--video`, the run looks like a person working\.\*\*/);
  assert.match(flat, /a literal value[^.]* is typed key by key/);
  assert.ok(flat.includes(`about ${KEY_DELAY_MS} ms a key`));
  assert.ok(flat.includes(`at most ${TYPING_BUDGET_MS / 1000} seconds`));
  assert.match(flat, /A fill from a `\{\{env:QA_…\}\}` placeholder is never typed key by key/);
  assert.match(flat, /moves to each `click` target before the click/);
  assert.match(flat, /taken out of the page for every still/);
  assert.match(flat, /Without `--video`, a fill is one fill and there is no pointer/);
});

test("a long literal types faster, so its pauses stay within the budget", () => {
  assert.equal(keyDelay("Ada"), KEY_DELAY_MS);
  assert.equal(keyDelay(""), KEY_DELAY_MS);
  const long = "x".repeat(10_000);
  assert.ok(keyDelay(long) * long.length <= TYPING_BUDGET_MS);
});

// ── `run.playwright` and loopback-spelling notes (#533) ──────────────────────

/** A stub Playwright module that records its launches and fires route handlers and response events. */
function stubPlaywrightModule(
  requestsToFire = [],
  pageUrl = "http://127.0.0.1:3000/",
  responsesToFire = [],
) {
  const state = { launched: 0 };
  const module = {
    chromium: {
      launch: async () => {
        state.launched += 1;
        return {
          newContext: async () => {
            let routeHandler;
            const listeners = {};
            const page = {
              url: () => pageUrl,
              on: (event, handler) => {
                (listeners[event] ??= []).push(handler);
              },
              goto: async () => {
                for (const reqUrl of requestsToFire) {
                  let continued = false;
                  await routeHandler?.({
                    request: () => ({
                      url: () => reqUrl,
                      isNavigationRequest: () => false,
                      frame: () => ({ page: () => page, parentFrame: () => null }),
                    }),
                    continue: () => {
                      continued = true;
                    },
                    abort: () => {
                      throw new Error(`unexpected abort for ${reqUrl}`);
                    },
                  });
                  assert.equal(continued, true, `request ${reqUrl} must continue`);
                }
                for (const resp of responsesToFire) {
                  for (const h of listeners.response ?? []) {
                    h({
                      status: () => resp.status,
                      headers: () => resp.headers ?? {},
                      request: () => ({
                        method: () => resp.method ?? "GET",
                        url: () => resp.url,
                      }),
                      text: async () => resp.body ?? "",
                    });
                  }
                }
              },
              frames: () => [
                {
                  $$eval: async () => [],
                  evaluate: async () => "",
                },
              ],
              screenshot: async () => Buffer.from("png"),
            };
            return {
              setDefaultTimeout: () => {},
              setDefaultNavigationTimeout: () => {},
              newPage: async () => page,
              newCDPSession: async () => ({ on: () => {}, send: async () => {} }),
              route: async (_pattern, handler) => {
                routeHandler = handler;
              },
              on: () => {},
              close: async () => {},
            };
          },
          close: async () => {},
        };
      },
    },
  };
  return { module, state };
}

test("web.mjs resolves Playwright from `run.playwright` (or `--playwright-dir`) while run from the repo root", async () => {
  const repo = mkdtempSync(join(tmpdir(), "web-subdir-"));
  try {
    mkdirSync(join(repo, "react-frontend", "node_modules", "playwright"), { recursive: true });
    writeFileSync(join(repo, "react-frontend", "package.json"), "{}");
    const fakeBrowser = join(repo, "react-frontend", "chromium-bin");
    writeFileSync(fakeBrowser, "");
    const launchMarker = join(repo, "launched.txt");
    writeFileSync(
      join(repo, "react-frontend", "node_modules", "playwright", "index.js"),
      [
        `const fs = require("node:fs");`,
        `module.exports = {`,
        `  chromium: {`,
        `    executablePath: () => ${JSON.stringify(fakeBrowser)},`,
        `    launch: async () => {`,
        `      fs.writeFileSync(${JSON.stringify(launchMarker)}, "ok");`,
        `      const page = {`,
        `        url: () => "http://127.0.0.1:3000/",`,
        `        goto: async () => {},`,
        `        frames: () => [{ $$eval: async () => [], evaluate: async () => "" }],`,
        `        screenshot: async () => Buffer.from("png"),`,
        `      };`,
        `      return {`,
        `        newContext: async () => ({`,
        `          setDefaultTimeout: () => {},`,
        `          setDefaultNavigationTimeout: () => {},`,
        `          newPage: async () => page,`,
        `          newCDPSession: async () => ({ on: () => {}, send: async () => {} }),`,
        `          route: async () => {},`,
        `          on: () => {},`,
        `          close: async () => {},`,
        `        }),`,
        `        close: async () => {},`,
        `      };`,
        `    },`,
        `  },`,
        `};`,
      ].join("\n"),
    );

    const seqPath = join(repo, "tmp", "qa", "s1-web.json");
    mkdirSync(dirname(seqPath), { recursive: true });
    writeFileSync(
      seqPath,
      JSON.stringify({
        actions: [
          { session: "A", goto: "/" },
          { session: "A", step: "Home" },
        ],
      }),
    );
    const outDir = join(repo, "tmp", "qa", "s1-web");

    // Without `run.playwright`, running from `repo` does not load `react-frontend`.
    const withoutConfig = await main(
      ["run", seqPath, "--base", "http://127.0.0.1:3000", "--out", outDir],
      { env: {}, cwd: repo },
    );
    assert.equal(withoutConfig.code, 2);
    assert.equal(existsSync(launchMarker), false);

    // With `--playwright-dir react-frontend`, it loads from `react-frontend` while keeping repo paths.
    const withFlag = await main(
      [
        "run",
        seqPath,
        "--base",
        "http://127.0.0.1:3000",
        "--out",
        outDir,
        "--playwright-dir",
        "react-frontend",
      ],
      { env: {}, cwd: repo },
    );
    assert.equal(withFlag.code, 0, withFlag.out);
    assert.equal(existsSync(launchMarker), true);
    assert.equal(existsSync(join(outDir, "steps.json")), true);

    // With `run.playwright: react-frontend` in `qa.config.yml`, no flag is needed.
    rmSync(launchMarker, { force: true });
    writeFileSync(join(repo, "qa.config.yml"), "run:\n  playwright: react-frontend\n");
    const withConfig = await main(
      ["run", seqPath, "--base", "http://127.0.0.1:3000", "--out", outDir],
      { env: {}, cwd: repo },
    );
    assert.equal(withConfig.code, 0, withConfig.out);
    assert.equal(existsSync(launchMarker), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("loopbackNote flags differently spelled loopback hosts and ignores matching or non-loopback ones", () => {
  assert.equal(
    loopbackNote("http://127.0.0.1:3000", "http://localhost:8000/api/me"),
    "the page at 127.0.0.1:3000 called localhost:8000; a SameSite cookie set by one is not sent from the other",
  );
  assert.equal(
    loopbackNote("http://[::1]:3000", "http://localhost:8000/api/me"),
    "the page at [::1]:3000 called localhost:8000; a SameSite cookie set by one is not sent from the other",
  );
  assert.equal(loopbackNote("http://localhost:3000", "http://localhost:8000/api/me"), null);
  assert.equal(loopbackNote("http://127.0.0.1:3000", "http://127.0.0.1:8000/api/me"), null);
  assert.equal(loopbackNote("http://127.0.0.1:3000", "https://cdn.example.com/a.js"), null);
  assert.equal(loopbackNote("https://qa.example.com", "http://localhost:8000/api"), null);
});

test("runSequence records one loopback note in steps.json without blocking, and none when spellings match", async () => {
  const outMismatch = mkdtempSync(join(tmpdir(), "web-loopback-mismatch-"));
  const outMatch = mkdtempSync(join(tmpdir(), "web-loopback-match-"));
  try {
    const seq = {
      actions: [
        { session: "A", goto: "/" },
        { session: "A", step: "Home" },
      ],
    };
    const mismatchStub = stubPlaywrightModule([
      "http://localhost:8000/api/one",
      "http://localhost:8000/api/two",
    ]);
    const mismatch = await runSequence(seq, {
      base: "http://127.0.0.1:3000",
      env: {},
      out: outMismatch,
      video: false,
      playwright: mismatchStub.module,
    });
    assert.equal(mismatch.completed, true);
    const savedMismatch = JSON.parse(readFileSync(join(outMismatch, "steps.json"), "utf8"));
    assert.deepEqual(savedMismatch.notes, [
      "the page at 127.0.0.1:3000 called localhost:8000; a SameSite cookie set by one is not sent from the other",
    ]);

    const matchStub = stubPlaywrightModule(
      ["http://localhost:8000/api/one"],
      "http://localhost:3000/",
    );
    const match = await runSequence(seq, {
      base: "http://localhost:3000",
      env: {},
      out: outMatch,
      video: false,
      playwright: matchStub.module,
    });
    assert.equal(match.completed, true);
    const savedMatch = JSON.parse(readFileSync(join(outMatch, "steps.json"), "utf8"));
    assert.deepEqual(savedMatch.notes, []);
    assert.deepEqual(savedMatch.rateLimits, []);
  } finally {
    rmSync(outMismatch, { recursive: true, force: true });
    rmSync(outMatch, { recursive: true, force: true });
  }
});

test(
  "Chromium: a page at 127.0.0.1 calling localhost records one loopback note and the request goes through",
  { skip: NEEDS_CHROMIUM },
  async () => {
    otherSeen.length = 0;
    const { code, steps } = await drive([
      { session: "A", goto: "/framed" },
      { session: "A", wait: { role: "heading", name: "Framed" } },
      { session: "A", step: "Loaded" },
    ]);
    assert.equal(code, 0);
    assert.deepEqual(steps.notes, [
      `the page at 127.0.0.1:${port} called localhost:${other.address().port}; a SameSite cookie set by one is not sent from the other`,
    ]);
    assert.deepEqual(otherSeen, ["/embedded"]);
  },
);

// ── Rate-limit recording (#538) ────────────────────────────────────────────

test("runSequence records 429 and 503-with-Retry-After in steps.json, never the body or other statuses (#538)", async () => {
  const out = mkdtempSync(join(tmpdir(), "web-rate-limit-"));
  try {
    const seq = {
      actions: [
        { session: "A", goto: "/login" },
        { session: "A", step: "After login" },
      ],
    };
    const stub = stubPlaywrightModule([], "http://127.0.0.1:3000/", [
      { status: 200, method: "GET", url: "http://127.0.0.1:3000/sign-in", body: "ok body" },
      { status: 401, method: "POST", url: "http://127.0.0.1:3000/api/login", body: "bad auth" },
      {
        status: 503,
        method: "GET",
        url: "http://127.0.0.1:3000/health",
        headers: {},
        body: "plain 503",
      },
      {
        status: 429,
        method: "POST",
        url: `http://127.0.0.1:3000/api/login?email=${encodeURIComponent(EMAIL)}`,
        headers: { "retry-after": "30" },
        body: "DO_NOT_RECORD_429_BODY",
      },
      {
        status: 503,
        method: "GET",
        url: "http://127.0.0.1:3000/api/me",
        headers: { "Retry-After": "120" },
        body: "DO_NOT_RECORD_503_BODY",
      },
      {
        status: 429,
        method: "GET",
        url: "http://127.0.0.1:3000/api/other",
        headers: {},
        body: "DO_NOT_RECORD_429_NO_HEADER",
      },
    ]);
    const result = await runSequence(seq, {
      base: "http://127.0.0.1:3000",
      env: ENV,
      out,
      video: false,
      playwright: stub.module,
    });
    assert.equal(result.completed, true);
    const saved = JSON.parse(readFileSync(join(out, "steps.json"), "utf8"));
    assert.deepEqual(saved.rateLimits, [
      {
        session: "A",
        step: 1,
        method: "POST",
        host: "127.0.0.1:3000",
        path: "/api/login?email=[redacted:QA_A_EMAIL]",
        status: 429,
        retryAfter: "30",
      },
      {
        session: "A",
        step: 1,
        method: "GET",
        host: "127.0.0.1:3000",
        path: "/api/me",
        status: 503,
        retryAfter: "120",
      },
      {
        session: "A",
        step: 1,
        method: "GET",
        host: "127.0.0.1:3000",
        path: "/api/other",
        status: 429,
        retryAfter: null,
      },
    ]);
    const dumped = JSON.stringify(saved);
    assert.ok(!dumped.includes("DO_NOT_RECORD"), "never records response body");
    assert.ok(!dumped.includes(EMAIL), "redacts sign-in values in path");
    assert.ok(!dumped.includes('"status":200') && !dumped.includes('"status":401'));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test(
  "Chromium: web.mjs records 429 and 503 with Retry-After on document and request responses, and ignores plain 503 (#538)",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const { code, summary, steps, out, stdout } = await drive([
      { session: "A", goto: "/rate-limit-429" },
      { session: "A", goto: "/rate-limit-503-plain" },
      { session: "B", goto: "/rate-limit-503-retry" },
      { session: "B", goto: "/rate-limit-fetch" },
      { session: "B", click: { role: "button", name: "Trigger" } },
      { session: "B", step: "Done" },
    ]);
    assert.equal(code, 0, stdout);
    assert.deepEqual(steps.rateLimits, [
      {
        session: "A",
        step: 1,
        method: "GET",
        host: `127.0.0.1:${port}`,
        path: "/rate-limit-429",
        status: 429,
        retryAfter: "30",
      },
      {
        session: "B",
        step: 3,
        method: "GET",
        host: `127.0.0.1:${port}`,
        path: "/rate-limit-503-retry",
        status: 503,
        retryAfter: "45",
      },
      {
        session: "B",
        step: 5,
        method: "POST",
        host: `127.0.0.1:${port}`,
        path: "/rate-limit-429?from=btn",
        status: 429,
        retryAfter: "30",
      },
    ]);
    assert.deepEqual(summary.rateLimits, steps.rateLimits);
    const written = allText(out) + stdout;
    assert.ok(!written.includes("secret rate limit body"));
    assert.ok(!written.includes("service unavailable body"));
    assert.ok(!written.includes("Plain 503 body"));
  },
);

test("runSequence keeps host on rateLimits so third-party 429s stay distinct from the app and its multi-port API", async () => {
  const out = mkdtempSync(join(tmpdir(), "web-rate-limit-host-"));
  try {
    const seq = {
      actions: [
        { session: "A", goto: "/login" },
        { session: "A", step: "After login" },
      ],
    };
    const stub = stubPlaywrightModule([], "http://localhost:3000/", [
      {
        status: 429,
        method: "GET",
        url: "https://fonts.googleapis.com/css2?family=Inter",
        headers: { "retry-after": "10" },
        body: "third-party limit",
      },
      {
        status: 429,
        method: "POST",
        url: "http://localhost:8000/api/login",
        headers: { "retry-after": "30" },
        body: "api limit",
      },
    ]);
    const result = await runSequence(seq, {
      base: "http://localhost:3000",
      env: ENV,
      out,
      video: false,
      playwright: stub.module,
    });
    assert.equal(result.completed, true);
    const saved = JSON.parse(readFileSync(join(out, "steps.json"), "utf8"));
    assert.deepEqual(saved.rateLimits, [
      {
        session: "A",
        step: 1,
        method: "GET",
        host: "fonts.googleapis.com",
        path: "/css2?family=Inter",
        status: 429,
        retryAfter: "10",
      },
      {
        session: "A",
        step: 1,
        method: "POST",
        host: "localhost:8000",
        path: "/api/login",
        status: 429,
        retryAfter: "30",
      },
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// ── A still that shows a sign-in value is redacted, not withheld (#568) ─────

const MAGENTA = "rgb(255, 0, 255)";
const GREEN = "rgb(0, 128, 0)";
const shown = (inner, style = "") =>
  `<div style="font:22px sans-serif;margin:12px;${style}"><span style="color:${GREEN}">Signed in as</span> ${inner} <span style="color:${GREEN}">today</span></div>`;
const value = (text = EMAIL, style = "") =>
  `<span style="color:${MAGENTA};${style}">${text}</span>`;

/** The pages a redaction test drives: each draws the email in magenta and its neighbours in green. */
function redactPages() {
  const fixed = (head, body, tail = "") => `<style>body{margin:0}${head}</style>${body}${tail}`;
  return {
    header: shown(value()),
    upper: shown(value(EMAIL.toLowerCase(), "text-transform:uppercase")),
    split: shown(
      `<b style="color:${MAGENTA}">admin@</b><i style="color:${MAGENTA}">example.test</i>`,
    ),
    shadow:
      shown('<span id="h"></span>', "") +
      `<script>document.getElementById('h').attachShadow({mode:'open'}).innerHTML='${value()}'</script>`,
    rotated: shown(value(EMAIL, "display:inline-block;transform:rotate(17deg)"), "margin:70px"),
    table:
      '<table border=1 style="font:18px sans-serif">' +
      Array.from(
        { length: 30 },
        (_, i) => `<tr><td>${i}</td><td>${i === 7 ? value() : "other@x.test"}</td></tr>`,
      ).join("") +
      "</table>" +
      shown("", ""),
    iframe: shown(
      `<iframe style="border:4px solid #888;padding:6px" width="420" height="70" srcdoc='${shown(value())}'></iframe>`,
    ),
    crossorigin: shown(
      `<iframe width="420" height="70" src="${otherBase}/redact-embedded"></iframe>`,
    ),
    mutating:
      shown(value()) +
      "<script>let k=0;setInterval(()=>{document.body.style.paddingLeft=(k++%2?0:40)+'px'},5)</script>",
    cssom: fixed(
      "#p{position:relative;left:0}",
      `<div id="p">${shown(value())}</div>`,
      "<script>const r=document.styleSheets[0].cssRules[1];let k=0;setInterval(()=>{r.style.left=(k++%2?0:120)+'px'},3)</script>",
    ),
    animated: fixed(
      "@keyframes m{from{transform:translateX(0)}to{transform:translateX(300px)}}.v{display:inline-block;animation:m 1s linear infinite alternate}",
      shown(value(EMAIL, "").replace("<span", '<span class="v"')),
    ),
    transition: fixed(
      ".v{display:inline-block;transition:transform 5s}",
      shown(value(EMAIL, "").replace("<span", '<span class="v" id="s"')),
      "<script>setTimeout(()=>{document.getElementById('s').style.transform='translateX(200px)';document.body.append(Object.assign(document.createElement('p'),{textContent:'go'}))},50)</script>",
    ),
    textshadow: shown(value(EMAIL, ""), `text-shadow:0 40px 0 ${MAGENTA}`),
    filter: shown(value(), "filter:drop-shadow(0 40px 0 magenta)"),
    reflect: shown(value(), "-webkit-box-reflect:below 0"),
    ancestor: `<div style="text-shadow:0 0 2px #888"><section>${shown(value())}</section></div>`,
    // The font is asked for after the page has loaded, and never answered.
    fonts:
      `<style>@font-face{font-family:Slow;src:url(/slow-font.woff2)}</style>` +
      shown(value(EMAIL, "").replace("<span", '<span id="f"')) +
      "<script>setTimeout(()=>{document.getElementById('f').style.fontFamily='Slow';document.body.append(Object.assign(document.createElement('p'),{textContent:'go'}))},50)</script>",
    // Counts the mutations the page sees outside its own report, and the globals it gains.
    counted:
      shown(value()) +
      '<p id="report">counting</p><script>' +
      "window.ticks = 0; const base = new Set(Object.getOwnPropertyNames(window));" +
      "let seen = 0; new MutationObserver((records) => {" +
      // The video's own pointer marker comes and goes by design: not the capture's.
      "  const own = (r) => [r.target, ...r.addedNodes, ...r.removedNodes].some((n) => n.id === '" +
      POINTER_ID +
      "');" +
      "  seen += records.filter((r) => r.target.id !== 'report' && r.target.parentNode?.id !== 'report' && !own(r)).length;" +
      "}).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });" +
      "const timer = setInterval(() => { if (window.ticks >= 40) return clearInterval(timer); window.ticks++; const extra = Object.getOwnPropertyNames(window).filter((n) => !base.has(n) && n !== 'ticks');" +
      "  document.getElementById('report').textContent = `seen ${seen}, extra [${extra}], ticks ${window.ticks}`; }, 20);" +
      "</script>",
    // Arms three one-shot callbacks 500 ms ahead when clicked; each marks the report.
    oneshot:
      shown(value()) +
      '<button onclick="arm()">Arm</button><p id="report">idle</p><script>' +
      "const done = []; const mark = (n) => { done.push(n); document.getElementById('report').textContent = done.sort().join(', ') + ' ran'; };" +
      "addEventListener('message', () => mark('message'));" +
      "function arm() { setTimeout(() => mark('timer'), 500); setTimeout(() => postMessage('x', '*'), 500);" +
      "  setTimeout(() => fetch('/').then(() => mark('fetch')), 500); }" +
      "</script>",
    // A copy that is not shown (visibility:hidden, but with a box) beside a copy no text range
    // can place (the selected option): the counts match, the shown copy would be left bare.
    hiddenCopy:
      shown(value()) +
      `<select><option>${EMAIL}</option></select>` +
      `<div style="visibility:hidden">${EMAIL}</div>`,
    // The same, with the shown copy split by text that is not rendered, so no range finds it.
    hiddenSplit:
      shown(
        `<span style="color:${MAGENTA}">admin<span style="display:none">x</span>@example.test</span>`,
      ) + `<div style="visibility:hidden">${EMAIL}</div>`,
    // The value is also the selected option of a native select, which no text range locates.
    select: shown(value()) + `<select><option>${EMAIL}</option></select>`,
    // A field the page fills with the value, just after the first check, in the bracket.
    lateField: shown(value()) + '<input id="late" aria-label="Late">',
    frameFilter: shown(
      `<iframe style="filter:blur(1px)" width="420" height="70" srcdoc='${shown(value())}'></iframe>`,
    ),
  };
}

/** Counts, in a PNG, the pixels of the marker's magenta (the value) and of green (its neighbours). */
let measurer = null;
async function measure(png) {
  measurer ??= await (async () => {
    const browser = await PLAYWRIGHT.module.chromium.launch({ headless: true });
    return { browser, page: await browser.newPage() };
  })();
  return measurer.page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const count = { magenta: 0, green: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      // The marker is pure magenta and its neighbours pure green: no mix of the two
      // (nor sub-pixel anti-aliasing of either) reads as the other.
      if (r >= 200 && b >= 200 && g <= 100) count.magenta += 1;
      else if (g > r + 50 && g > b + 50) count.green += 1;
    }
    return count;
  }, png.toString("base64"));
}

/**
 * Drives `/redact/<name>` after a fill has named the email, and returns the step, the
 * published still (or null), the raw screenshot the driver took, and the output folder.
 * @param {string} name
 * @param {{ before?: object[], seam?: (page: any, png: Buffer) => Promise<void>, video?: boolean,
 *   env?: Record<string, string>, after?: object[] }} [options]
 */
async function redactRun(name, { before = [], seam, video = false, env = ENV, after = [] } = {}) {
  const out = mkdtempSync(join(tmpdir(), "web-redact-"));
  /** @type {Buffer | null} */
  let raw = null;
  // While the page is paused the driver hands over its CDP session: the page's own
  // `evaluate` is not used then (a seam acts on the page through `inPage`).
  const screenshot = async (pageHandle, cdp) => {
    raw = await stillShot(pageHandle, cdp);
    await seam?.(pageHandle, raw, cdp);
    return raw;
  };
  const result = await runSequence(
    {
      actions: [
        { session: "A", goto: "/sign-in" },
        { session: "A", fill: { label: "Note" }, value: "{{env:QA_A_EMAIL}}" },
        { session: "A", fill: { label: "Note" }, value: "" },
        { session: "A", goto: `/redact/${name}` },
        ...before,
        { session: "A", step: "Shown" },
        ...after,
      ],
    },
    { base, env, out, video, playwright: PLAYWRIGHT.module, screenshot },
  );
  assert.equal(result.completed, true, JSON.stringify(result.error));
  const step = result.steps[0];
  const files = readdirSync(out);
  const png = step.still ? readFileSync(join(out, step.still)) : null;
  // The output folder is removed by the caller (`done`) once it has looked at it.
  return { step, steps: result.steps, png, raw, files, out, videos: result.videos };
}
/** Runs a function in the page's own world over CDP, as a seam does while the page is paused. */
const inPage = async (cdp, fn, arg) =>
  (
    await cdp.send("Runtime.evaluate", {
      expression: `(${fn})(${JSON.stringify(arg)})`,
      returnByValue: true,
    })
  ).result.value;
const done = (run) => rmSync(run.out, { recursive: true, force: true });

for (const name of ["header", "upper", "split", "shadow", "rotated", "table", "iframe"]) {
  test(
    `a value shown as ${name} is covered in the published still, and its neighbours are kept`,
    { skip: NEEDS_CHROMIUM },
    async () => {
      const run = await redactRun(name);
      try {
        assert.equal(run.step.withheld, null, String(run.step.withheld));
        assert.ok(run.png, "the still is published");
        const raw = await measure(run.raw);
        assert.ok(raw.magenta > 100, `the page draws the value (${raw.magenta} marker pixels)`);
        const kept = await measure(run.png);
        assert.equal(kept.magenta, 0, "no pixel of the value is left");
        assert.ok(
          kept.green >= raw.green / 2,
          `the text around it is kept (${kept.green}/${raw.green})`,
        );
        assert.deepEqual(run.step.masked, ["QA_A_EMAIL"]);
        assert.ok(!allText(run.out).includes(EMAIL));
      } finally {
        done(run);
      }
    },
  );
}

test(
  "a value shown with a script that rewrites the DOM, or a stylesheet rule, every few ms is still covered",
  { skip: NEEDS_CHROMIUM },
  async () => {
    // The page's scripts are paused for the capture: its own changes cannot move the value.
    for (let i = 0; i < 6; i++)
      for (const name of ["mutating", "cssom"]) {
        const run = await redactRun(name);
        try {
          assert.equal(run.step.withheld, null, `${name} run ${i}: ${run.step.withheld}`);
          assert.equal((await measure(run.png)).magenta, 0, `${name} run ${i}`);
        } finally {
          done(run);
        }
      }
  },
);

test(
  "a frame on another host is read like any other, or the still is withheld",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const run = await redactRun("crossorigin");
    try {
      if (run.step.still) assert.equal((await measure(run.png)).magenta, 0);
      else assert.match(run.step.withheld, /sign-in value is on the screen/);
      assert.equal(
        run.files.some((f) => f.endsWith(".png")),
        Boolean(run.step.still),
      );
    } finally {
      done(run);
    }
  },
);

for (const [name, why] of [
  ["animated", /animation or transition is running/],
  ["textshadow", /paint outside its text/],
  ["filter", /paint outside its text/],
  ["reflect", /paint outside its text/],
  ["ancestor", /paint outside its text/],
  ["frameFilter", /paint outside its text/],
  ["fonts", /fonts are still loading/],
  ["select", /could not be matched/],
  ["hiddenCopy", /could not be matched/],
  ["hiddenSplit", /could not be matched/],
]) {
  const wait = name === "fonts" ? [{ session: "A", wait: { text: "go" } }] : [];
  test(
    `a ${name} page withholds the still and writes no file`,
    { skip: NEEDS_CHROMIUM },
    async () => {
      const run = await redactRun(name, { before: wait });
      try {
        assert.equal(run.step.still, null);
        assert.match(run.step.withheld, why);
        assert.match(run.step.withheld, /sign-in value is on the screen/);
        assert.deepEqual(run.step.masked, []);
        assert.deepEqual(
          run.files.filter((f) => f.endsWith(".png")),
          [],
        );
      } finally {
        done(run);
      }
    },
  );
}

test(
  "a transition running when the still is taken withholds it",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const run = await redactRun("transition", { before: [{ session: "A", wait: { text: "go" } }] });
    try {
      assert.equal(run.step.still, null);
      assert.match(run.step.withheld, /animation or transition is running/);
    } finally {
      done(run);
    }
  },
);

test(
  "a change to the page while the still is taken, or a value that moved, withholds it",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const changes = {
      "a DOM mutation": (cdp) =>
        inPage(cdp, () => void document.body.append(document.createElement("i"))),
      // No DOM change: an adopted stylesheet moves the value, which no observer sees.
      "moved geometry": (cdp) =>
        inPage(cdp, () => {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync("body{padding-left:80px}");
          document.adoptedStyleSheets = [sheet];
        }),
    };
    for (const [what, change] of Object.entries(changes)) {
      const run = await redactRun("header", {
        seam: async (_page, _png, cdp) => {
          await change(cdp);
        },
      });
      try {
        assert.equal(run.step.still, null, what);
        assert.match(run.step.withheld, what === "moved geometry" ? /moved/ : /changed/, what);
        assert.deepEqual(
          run.files.filter((f) => f.endsWith(".png")),
          [],
          what,
        );
      } finally {
        done(run);
      }
    }
  },
);

test(
  "the capture changes nothing the page can see, and the page's scripts run again after it",
  { skip: NEEDS_CHROMIUM },
  async () => {
    for (const video of [false, true]) {
      const run = await redactRun("counted", {
        video,
        after: [
          { session: "A", wait: { text: "ticks 40" } },
          { session: "A", step: "Counted", subject: { text: "seen" } },
        ],
      });
      try {
        const [shot, counted] = run.steps;
        assert.equal(shot.withheld, null, String(shot.withheld));
        assert.deepEqual(shot.masked, ["QA_A_EMAIL"]);
        assert.match(counted.text, /^seen 0, extra \[\], ticks 40$/, `video: ${video}`);
        if (video) {
          assert.deepEqual(run.videos, ["video-a.webm"], "one video: the Session's own");
          assert.deepEqual(
            run.files.filter((f) => /webm|^\.video/.test(f)),
            ["video-a.webm"],
            "the redaction made no recording of its own",
          );
        }
      } finally {
        done(run);
      }
    }
  },
);

test(
  "the page's scripts are paused while the still is taken, and run again after",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const ticks = [];
    const run = await redactRun("counted", {
      seam: async (_page, _png, cdp) => {
        ticks.push(await inPage(cdp, () => window.ticks));
        await new Promise((resolve) => setTimeout(resolve, 250));
        ticks.push(await inPage(cdp, () => window.ticks));
      },
    });
    try {
      assert.equal(run.step.withheld, null, String(run.step.withheld));
      assert.equal(ticks[0], ticks[1], "its timer did not run during the capture");
    } finally {
      done(run);
    }
  },
);

/** A page and a CDP session that answer as a one-frame page would, and log what they were asked. */
function fakeCapture({ frames = 1, fail = null, paint = async (png) => png } = {}) {
  const log = [];
  let onPaused = null;
  let release = null;
  const cdp = {
    once: (event, handler) => {
      if (event === "Debugger.paused") onPaused = handler;
    },
    send: async (method, params) => {
      const isDebugger = method === "Runtime.evaluate" && params.expression === "debugger";
      log.push(isDebugger ? "debugger statement" : method);
      if (fail === method) throw new Error("the page said no");
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "main" }, childFrames: [] } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (isDebugger) {
        // The page stops here, and the call returns when it resumes.
        queueMicrotask(() => onPaused?.({}));
        await new Promise((resolve) => (release = resolve));
        return {};
      }
      if (method === "Debugger.resume") release?.();
      if (method === "Runtime.evaluate") {
        const expression = params.expression;
        const result = expression.includes("getAnimations")
          ? {
              running: 0,
              fonts: "loaded",
              scroll: [0, 0],
              size: [1280, 720],
              ink: false,
              found: [[0, 10, 10, 100, 20]],
            }
          : expression.includes("takeRecords")
            ? 0
            : null;
        return { result: { value: result } };
      }
      return {};
    },
  };
  const page = {
    frames: () => Array.from({ length: frames }, () => ({})),
  };
  const shoot = async () => {
    log.push("shoot");
    return Buffer.from("png");
  };
  return {
    cdp,
    page,
    shoot,
    paint,
    log,
    values: [{ value: EMAIL, exact: false, names: ["QA_A_EMAIL"] }],
  };
}

test("a read that works pauses the scripts, shoots, resumes, then paints", async () => {
  const fake = fakeCapture();
  const result = await redactedStill(fake);
  assert.deepEqual(result.names, ["QA_A_EMAIL"]);
  const order = fake.log.filter((m) => /Debugger|debugger|shoot/.test(m));
  assert.deepEqual(order, [
    "Debugger.enable",
    "debugger statement",
    "shoot",
    "Debugger.resume",
    "Debugger.disable",
  ]);
});

for (const [what, options] of [
  ["a frame that cannot be frozen and read (not in the page's own tree)", { frames: 2 }],
  ["a world that cannot be made", { fail: "Page.createIsolatedWorld" }],
  ["a page that cannot be paused", { fail: "Debugger.enable" }],
  ["boxes that cannot be painted", { paint: async () => Promise.reject(new Error("no canvas")) }],
]) {
  test(`${what} withholds the still, and nothing is left paused`, async () => {
    const fake = fakeCapture(options);
    const result = await redactedStill(fake);
    assert.match(result.withheld, /sign-in value is on the screen, and it could not be redacted/);
    assert.equal(result.png, undefined);
    const paused = fake.log.filter((m) => m === "debugger statement");
    const resumed = fake.log.filter((m) => m === "Debugger.resume");
    assert.equal(resumed.length, paused.length, "every pause is undone");
  });
}

test("a page whose scripts cannot be resumed ends the run instead of going on", async () => {
  const fake = fakeCapture({ fail: "Debugger.resume" });
  await assert.rejects(redactedStill(fake), /could not be resumed/);
});

test(
  "a field that gets a sign-in value after the first check, while the page is paused, withholds the still",
  { skip: NEEDS_CHROMIUM },
  async () => {
    const run = await redactRun("lateField", {
      seam: async (_page, _png, cdp) => {
        // Set while the page is paused, after the first read and before the second.
        await inPage(
          cdp,
          (text) => {
            document.getElementById("late").value = text;
          },
          EMAIL,
        );
      },
    });
    try {
      assert.equal(run.step.still, null);
      assert.match(run.step.withheld, /sign-in value is on the screen/);
      assert.deepEqual(
        run.files.filter((f) => f.endsWith(".png")),
        [],
      );
    } finally {
      done(run);
    }
  },
);

test(
  "a timer, a message and a fetch that come due while the page is paused still run after it",
  { skip: NEEDS_CHROMIUM },
  async () => {
    // Armed by a click, 500 ms ahead; the seam then holds the page for a full second.
    const run = await redactRun("oneshot", {
      before: [{ session: "A", click: { role: "button", name: "Arm" } }],
      seam: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      },
      after: [
        { session: "A", wait: { text: "fetch, message, timer ran" } },
        { session: "A", step: "Ran", subject: { text: "ran" } },
      ],
    });
    try {
      assert.equal(run.step.withheld, null, String(run.step.withheld));
      assert.deepEqual(run.step.masked, ["QA_A_EMAIL"]);
      assert.equal(run.steps[1].text, "fetch, message, timer ran");
    } finally {
      done(run);
    }
  },
);

test("ADAPTER.md names each ink-overflow style the driver withholds on, and the padding", () => {
  const flat = adapterDoc.replace(/\s+/g, " ");
  for (const style of INK_STYLES) assert.ok(flat.includes(`\`${style}\``), style);
  assert.ok(flat.includes(`padded by ${REDACT_PAD} px`), "the box padding");
  assert.ok(flat.includes(`wider than ${REDACT_PAD} px`), "the stroke width limit");
});
