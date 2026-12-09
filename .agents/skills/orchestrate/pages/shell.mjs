/**
 * The one page shell of the orchestrate pages: the document, the header with
 * when the page was built and how to rebuild it, an optional banner, and the
 * small script that shows one page at a time by its hash. The past-runs
 * dashboard and the live board use it. Their look is the shared dashboard
 * theme (`theme.css`, beside this file; docs/design/dashboard-foundation/README.md)
 * with the pages' own layer over it (`shared.css`), which uses its tokens only.
 *
 * Pages are `<section class="page" id="<route>">` blocks. Everything is
 * static HTML: the script only shows, filters, copies and downloads, so the
 * page works offline and holds no credential.
 */

import { readFileSync } from "node:fs";

/** The shared dashboard theme: tokens and `ak-` components, byte for byte. */
export const THEME = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
/** The pages' own layer over the theme. */
export const PAGE_STYLE = readFileSync(new URL("./shared.css", import.meta.url), "utf8");
/** What a page inlines: the theme, then its own layer. */
export const STYLE = `${THEME}\n${PAGE_STYLE}`;

/**
 * The status vocabulary: every state word the pages draw, and its role (theme.css's
 * `.ak-role-*`: a colour and a shape). A word not listed is drawn neutral, and the tests fail.
 */
export const STATUS_ROLES = Object.freeze({
  // Not started, set aside or ended without a result.
  planned: "neutral",
  dropped: "neutral",
  void: "neutral",
  abandoned: "neutral",
  reported: "neutral",
  "not uploaded": "neutral",
  // At work.
  running: "accent",
  pending: "accent",
  open: "accent",
  "sent back": "accent",
  "sent-back": "accent",
  // Went well.
  landed: "success",
  pass: "success",
  passed: "success",
  "qa-pass": "success",
  success: "success",
  verified: "success",
  "ready to merge": "success",
  upheld: "success",
  // Finished.
  merged: "done",
  reviewed: "done",
  analysed: "done",
  "analysis-delivered": "done",
  "review-delivered": "done",
  // Needs a person, or only partly done.
  waiting: "attention",
  parked: "attention",
  "awaiting ruling review": "attention",
  "needs re-review": "attention",
  unreviewed: "attention",
  "partly-merged": "attention",
  // Probably stuck, or reversed.
  stalled: "severe",
  overturned: "severe",
  // Failed.
  crashed: "danger",
  fail: "danger",
  failed: "danger",
  failure: "danger",
  "qa-fail": "danger",
  error: "danger",
});

/** What each role says about a state, in the order the Key page lists them. */
export const ROLE_MEANINGS = Object.freeze({
  neutral: "not started, set aside, or ended without a result",
  accent: "at work",
  success: "went well",
  done: "finished",
  attention: "needs a person, or only partly done",
  severe: "probably stuck, or reversed",
  danger: "failed",
});

/** The role of a state word, which gives its pill's shape and colour: `neutral` when it is not in `STATUS_ROLES`. */
export const statusRole = (word) => STATUS_ROLES[String(word)] ?? "neutral";

/** Escape text for HTML, attribute values included. */
export const esc = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/**
 * The page id an address's hash names: decoded, then through `aliases` (a route prefix to the
 * prefix it stands for). The home page when the hash names none, or does not decode.
 * It runs in the page as written: it must use nothing outside itself.
 */
export function routeOf(hash, { home = null, aliases = {} } = {}) {
  let id = "";
  try {
    id = decodeURIComponent(String(hash).replace(/^#/, ""));
  } catch {
    id = "";
  }
  id = id || home || "/";
  for (const [from, to] of Object.entries(aliases))
    if (id === from || id.startsWith(from + "/")) return to + id.slice(from.length);
  return id;
}

/**
 * The Repository switcher's option a page belongs to: the repository's page or a page under it,
 * never another repository whose name only begins the same. A page outside every repository's
 * route (a run's tabs, its Delegation and step pages) names its `owner` option instead.
 * Null when none is. It runs in the page as written: it must use nothing outside itself.
 */
export function switcherFor(pageId, values, owner = null) {
  const under = values.find((v) => v !== "/" && (pageId === v || pageId.startsWith(v + "/")));
  return under ?? (owner && owner !== "/" && values.includes(owner) ? owner : null);
}

const SCRIPT = `
(() => {
  const root = document.documentElement;
  const pages = [...document.querySelectorAll("section.page")];
  const byId = (id) => pages.find((p) => p.id === id);
  const routeOf = ${routeOf};
  const switcherFor = ${switcherFor};
  let aliases = {};
  try { aliases = JSON.parse(document.body.dataset.aliases || "{}"); } catch {}
  const route = () => {
    const id = routeOf(location.hash, { home: document.body.dataset.home, aliases });
    const page = byId(id) || byId(id + "/summary") || byId("/");
    pages.forEach((p) => p.classList.toggle("on", p === page));
    const switcher = document.getElementById("repo-switch");
    if (switcher) {
      const mine = switcherFor(page.id, [...switcher.options].map((o) => o.value), page.dataset.repo);
      switcher.value = mine ? mine : page.id === "/" ? "/" : switcher.value;
    }
    if (!id.startsWith("open=")) window.scrollTo(0, 0);
  };
  addEventListener("hashchange", route);
  route();
  // The theme toggle: System, Light or Dark, kept in this browser. System sets no attribute.
  const store = () => { try { return localStorage; } catch { return null; } };
  const theme = (t) => {
    if (t === "light" || t === "dark") root.dataset.theme = t; else delete root.dataset.theme;
    document.querySelectorAll("[data-theme-choice]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeChoice === (t || "system"))));
  };
  theme(store()?.getItem("ak-theme") ?? store()?.getItem("orchestrate-theme"));
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-theme-choice]");
    if (!b) return;
    store()?.setItem("ak-theme", b.dataset.themeChoice);
    theme(b.dataset.themeChoice);
  });
  const text = (id) => document.getElementById(id)?.textContent ?? "";
  document.addEventListener("click", (e) => {
    const copy = e.target.closest("[data-copy]");
    if (copy) navigator.clipboard?.writeText(text(copy.dataset.copy));
    const down = e.target.closest("[data-download]");
    if (down) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text(down.dataset.download)], { type: "text/plain" }));
      a.download = down.dataset.filename || "log.txt";
      a.click();
      URL.revokeObjectURL(a.href);
    }
  });
  document.addEventListener("change", (e) => {
    if (e.target.id === "repo-switch") location.hash = "#" + e.target.value;
    const range = e.target.closest("select[data-range-select]");
    if (range) {
      range.closest("section").querySelectorAll(".ranged").forEach((d) => { d.hidden = d.dataset.range !== range.value; });
      range.closest("section").querySelectorAll("select[data-range-select]").forEach((s) => { s.value = range.value; });
      return;
    }
    const select = e.target.closest("select[data-filter]");
    if (!select) return;
    const table = select.closest("section").querySelector("table[data-filterable]");
    const wanted = Object.fromEntries([...select.closest(".filters").querySelectorAll("select[data-filter]")].map((s) => [s.dataset.filter, s.value]));
    table.querySelectorAll("tbody tr").forEach((row) => {
      row.hidden = Object.entries(wanted).some(([k, v]) => v && row.dataset[k] !== v);
    });
  });
})();
`;

/**
 * @param {{title: string, brand?: string, head?: string, mainAttributes?: string, script?: string, builtAt: string, rebuild: string, banner?: string | null, controls?: string, nav: {href: string, label: string}[], switcher?: string, home?: string | null, aliases?: Record<string, string>, pages: {id: string, html: string}[]}} options
 *   `controls` is HTML (already escaped) for the header, before the theme toggle.
 *   `rebuild` is HTML (already escaped), shown after "Rebuild:". `switcher` is HTML
 *   (already escaped) for the header; `home` is the page id the document opens on
 *   when its address names none. `aliases` maps a route prefix to the one it stands for.
 */
export function shell({
  title,
  builtAt,
  rebuild,
  banner = null,
  controls = "",
  nav,
  switcher = "",
  home = null,
  aliases = {},
  pages,
  brand = title,
  head = "",
  mainAttributes = "",
  script = "",
}) {
  return `<!doctype html>
<html lang="en" class="js-off">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style>
${head ? `${head}\n` : ""}</head>
<body${home ? ` data-home="${esc(home)}"` : ""}${Object.keys(aliases).length ? ` data-aliases="${esc(JSON.stringify(aliases))}"` : ""}>
${banner ? `<div class="banner" role="note">${esc(banner)}</div>\n` : ""}<header class="top">
  <a class="brand" href="#/">${esc(brand)}</a>
  ${nav.map((n) => `<a href="${esc(n.href)}">${esc(n.label)}</a>`).join("\n  ")}
  ${switcher ? `${switcher}\n  ` : ""}<span class="grow"></span>
  <span class="built">Built ${esc(builtAt)}. Rebuild: ${rebuild}</span>
  ${controls ? `${controls}\n  ` : ""}<div class="ak-theme" role="group" aria-label="Theme">${["system", "light", "dark"].map((t) => `<button type="button" data-theme-choice="${t}" aria-pressed="${t === "system"}">${t[0].toUpperCase()}${t.slice(1)}</button>`).join("")}</div>
</header>
<main class="main"${mainAttributes ? ` ${mainAttributes}` : ""}>
${pages.map((p) => p.html).join("\n")}
</main>
<script>document.documentElement.classList.remove("js-off");${SCRIPT}</script>\n${script ? `<script>${script}</script>\n` : ""}
</body>
</html>
`;
}
