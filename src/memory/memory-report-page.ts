import type { MemoryReportData } from "./memory-report";

/**
 * The page behind `soma memory report`. Self-contained: inline style and script,
 * no external URL, and a CSP that forbids any request. Note text reaches the DOM
 * only through `textContent` / text nodes.
 */

// Series colors validated for color-vision deficiency in both modes; the table view is the contrast relief.
const STYLE = `
:root { color-scheme: light dark; --surface: #ffffff; --panel: #f6f6f6; --line: #e2e2e2; --text: #191919; --muted: #666666;
  --s1: #2a78d6; --s2: #eb6834; --s3: #1baf7a; }
@media (prefers-color-scheme: dark) {
  :root { --surface: #191919; --panel: #232323; --line: #383838; --text: #efefef; --muted: #9c9c9c;
    --s1: #3987e5; --s2: #d95926; --s3: #199e70; }
}
body { margin: 0; padding: 16px 24px; background: var(--surface); color: var(--text); font: 14px/1.45 system-ui, sans-serif; }
h1 { font-size: 20px; margin: 0; } h2 { font-size: 16px; margin: 24px 0 8px; }
a { color: var(--s1); }
.muted { color: var(--muted); }
nav { display: flex; gap: 16px; margin: 12px 0; border-bottom: 1px solid var(--line); padding-bottom: 8px; }
nav a[aria-current] { font-weight: 600; color: var(--text); }
.tiles { display: flex; flex-wrap: wrap; gap: 8px; }
.tile { background: var(--panel); border-radius: 8px; padding: 10px 14px; min-width: 130px; }
.tile strong { display: block; font-size: 22px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th button { all: unset; cursor: pointer; font-weight: 600; }
tr[aria-selected] { background: var(--panel); }
.filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; align-items: center; }
.split { display: flex; gap: 16px; align-items: flex-start; }
.split > .list { flex: 1 1 60%; overflow-x: auto; }
.split > .detail { flex: 1 1 40%; position: sticky; top: 8px; max-height: 95vh; overflow: auto; background: var(--panel); border-radius: 8px; padding: 12px; }
.detail dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; }
.detail dd { margin: 0; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--panel); padding: 10px; border-radius: 8px; }
.detail pre { background: var(--surface); }
.chart { display: flex; gap: 4px; align-items: flex-end; overflow-x: auto; padding-top: 4px; }
.axis { position: relative; min-width: 36px; color: var(--muted); font-size: 12px; margin-bottom: 20px; }
.axis span { position: absolute; right: 4px; transform: translateY(50%); }
.column { display: flex; flex-direction: column; align-items: center; min-width: 34px; flex: 1 1 34px; }
.stack { display: flex; flex-direction: column-reverse; justify-content: flex-start; gap: 2px; width: 100%; max-width: 24px; }
.stack div:last-child { border-radius: 4px 4px 0 0; }
.stack div:hover { filter: brightness(1.2); }
.month { font-size: 11px; color: var(--muted); height: 20px; white-space: nowrap; }
.legend { display: flex; gap: 16px; margin-bottom: 8px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; }
@media (max-width: 800px) { .split { flex-direction: column; } .split > * { width: 100%; box-sizing: border-box; } }
`;

const SCRIPT = String.raw`
"use strict";
var data = JSON.parse(document.getElementById("data").textContent);
var app = document.getElementById("app");
var tabs = [["overview", "Overview"], ["notes", "Durable notes"], ["digests", "Digests"], ["maintenance", "Maintenance"]];
var state = {
  notes: { filters: {}, search: "", sort: "id", dir: 1 },
  digests: { filters: {}, search: "", sort: "id", dir: -1 }
};
var byId = { notes: new Map(), digests: new Map() };
["notes", "digests"].forEach(function (view) { data[view].forEach(function (n) { byId[view].set(n.id, n); }); });

function el(tag, attrs, children) {
  var node = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (key) {
    if (key === "text") node.textContent = attrs[key];
    else if (key === "on") Object.keys(attrs.on).forEach(function (name) { node.addEventListener(name, attrs.on[name]); });
    else node.setAttribute(key, attrs[key]);
  });
  (children || []).forEach(function (child) {
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  });
  return node;
}

function route() {
  var hash = location.hash.slice(1);
  var colon = hash.indexOf(":");
  var view = colon === -1 ? hash : hash.slice(0, colon);
  if (!tabs.some(function (t) { return t[0] === view; })) view = "overview";
  return { view: view, id: colon === -1 ? "" : decodeURIComponent(hash.slice(colon + 1)) };
}

function noteLink(id) {
  var view = byId.notes.has(id) ? "notes" : byId.digests.has(id) ? "digests" : null;
  if (!view) return el("span", { text: id + " (not found)", "class": "muted" });
  return el("a", { href: "#" + view + ":" + encodeURIComponent(id), text: id });
}

function table(headers, rows) {
  return el("table", {}, [
    el("thead", {}, [el("tr", {}, headers.map(function (h) { return el("th", { text: h }); }))]),
    el("tbody", {}, rows.map(function (cells) {
      return el("tr", {}, cells.map(function (c) { return el("td", { text: String(c) }); }));
    }))
  ]);
}

var series = [["selfWritten", "Self-written digests", "var(--s1)"], ["fallback", "Fallback digests", "var(--s2)"], ["durable", "New durable notes", "var(--s3)"]];
var PLOT = 220;

function total(m) { return m.selfWritten + m.fallback + m.durable; }

function chart() {
  if (data.months.length === 0) return el("p", { text: "No writes yet.", "class": "muted" });
  var peak = Math.max.apply(null, data.months.map(total));
  var magnitude = Math.pow(10, Math.floor(Math.log10(peak)));
  var max = Math.ceil(peak / magnitude) * magnitude;
  var axis = el("div", { "class": "axis", style: "height:" + PLOT + "px" }, (max > 1 ? [0, max / 2, max] : [0, max]).map(function (v) {
    return el("span", { text: String(Math.round(v)), style: "bottom:" + (v / max) * PLOT + "px" });
  }));
  var columns = data.months.map(function (m) {
    var segments = series.filter(function (s) { return m[s[0]] > 0; }).map(function (s) {
      return el("div", {
        title: m.month + " · " + s[1] + ": " + m[s[0]],
        style: "background:" + s[2] + ";height:" + Math.max(2, (m[s[0]] / max) * PLOT) + "px"
      });
    });
    return el("div", { "class": "column", title: m.month + ": " + total(m) + " writes" }, [
      el("div", { "class": "stack", style: "height:" + PLOT + "px" }, segments),
      el("div", { "class": "month", text: m.month.slice(2) })
    ]);
  });
  return el("div", {}, [
    el("div", { "class": "legend" }, series.map(function (s) {
      return el("span", {}, [el("span", { "class": "swatch", style: "background:" + s[2] }), s[1]]);
    })),
    el("div", { "class": "chart" }, [axis].concat(columns)),
    el("details", {}, [
      el("summary", { text: "Table view" }),
      table(["Month"].concat(series.map(function (s) { return s[1]; })), data.months.map(function (m) {
        return [m.month, m.selfWritten, m.fallback, m.durable];
      }))
    ])
  ]);
}

function overview() {
  return [
    el("div", { "class": "tiles" }, data.tiles.map(function (t) {
      return el("div", { "class": "tile" }, [el("strong", { text: t[1] }), el("span", { text: t[0], "class": "muted" })]);
    })),
    el("h2", { text: "Audit probes" }),
    table(["Probe", "Result", "Gates health", "Detail"], data.probes.map(function (p) {
      return [p.name, p.ok ? "ok" : "FAIL", p.gatesHealth ? "yes" : "no", p.detail];
    })),
    el("h2", { text: "Writes per month" }),
    chart()
  ];
}

function yesNo(value) { return value ? "yes" : "no"; }

var views = {
  notes: {
    columns: [["id", "Id"], ["type", "Type"], ["trust", "Trust"], ["status", "Status"], ["inIndex", "In INDEX"], ["provenance", "Provenance"], ["lastVerified", "Last verified"], ["resurfaceCount", "Resurfaced"]],
    filters: [["type", "Type"], ["trust", "Trust"], ["status", "Status"], ["inIndex", "In INDEX"], ["provenance", "Provenance"]],
    value: function (n, key) { return key === "inIndex" ? yesNo(n.inIndex) : n[key]; },
    text: function (n) { return [n.id, n.body, n.hook, n.project, n.sourceOfTruth].join("\n"); }
  },
  digests: {
    columns: [["id", "Id"], ["kind", "Kind"], ["written", "Written"], ["archived", "Archived"], ["project", "Project"], ["created", "Created"]],
    filters: [["kind", "Kind"], ["written", "Written"], ["archived", "Archived"], ["project", "Project"]],
    value: function (n, key) {
      if (key === "written") return n.fallback ? "fallback" : "self-written";
      if (key === "archived") return yesNo(n.archived);
      if (key === "project") return n.project || "(none)";
      return n[key];
    },
    text: function (n) { return [n.id, n.body].join("\n"); }
  }
};

function detail(view, item) {
  if (!item) return el("div", { "class": "detail muted", text: "Select a row to read it." });
  var list = el("dl", {});
  item.frontmatter.forEach(function (pair) {
    list.appendChild(el("dt", { text: pair[0], "class": "muted" }));
    list.appendChild(el("dd", { text: pair[1] }));
  });
  var children = [el("h2", { text: item.id }), el("div", { text: item.path, "class": "muted" }), list];
  function linkRow(label, ids) {
    if (!ids || ids.length === 0) return;
    var parts = [label + ": "];
    ids.forEach(function (id, i) { if (i > 0) parts.push(", "); parts.push(noteLink(id)); });
    children.push(el("p", {}, parts));
  }
  linkRow("Links", item.links);
  linkRow("Superseded by", item.supersededBy);
  children.push(el("pre", { text: item.body }));
  return el("div", { "class": "detail" }, children);
}

function listView(name, selected) {
  var spec = views[name];
  var s = state[name];
  var body = el("tbody", {});
  var count = el("span", { "class": "muted" });

  function fill() {
    var needle = s.search.toLowerCase();
    var rows = data[name].filter(function (n) {
      return spec.filters.every(function (f) { return !s.filters[f[0]] || String(spec.value(n, f[0])) === s.filters[f[0]]; })
        && (!needle || spec.text(n).toLowerCase().indexOf(needle) !== -1);
    });
    rows.sort(function (a, b) {
      var x = spec.value(a, s.sort), y = spec.value(b, s.sort);
      var order = typeof x === "number" ? x - y : String(x).localeCompare(String(y));
      return order * s.dir || a.id.localeCompare(b.id);
    });
    count.textContent = rows.length + " of " + data[name].length;
    body.replaceChildren.apply(body, rows.map(function (n) {
      var attrs = n === selected ? { "aria-selected": "true" } : {};
      return el("tr", attrs, spec.columns.map(function (c, i) {
        return el("td", {}, [i === 0 ? noteLink(n.id) : String(spec.value(n, c[0]))]);
      }));
    }));
  }

  var controls = spec.filters.map(function (f) {
    var options = Array.from(new Set(data[name].map(function (n) { return String(spec.value(n, f[0])); }))).sort();
    var select = el("select", { on: { change: function () { s.filters[f[0]] = select.value; fill(); } } },
      [el("option", { value: "", text: "any" })].concat(options.map(function (o) { return el("option", { value: o, text: o }); })));
    select.value = s.filters[f[0]] || "";
    return el("label", {}, [f[1] + " ", select]);
  });
  var search = el("input", { type: "search", placeholder: "Search text", on: { input: function () { s.search = search.value; fill(); } } });
  search.value = s.search;

  var head = el("tr", {}, spec.columns.map(function (c) {
    return el("th", {}, [el("button", { text: c[1], on: { click: function () {
      s.dir = s.sort === c[0] ? -s.dir : 1;
      s.sort = c[0];
      fill();
    } } })]);
  }));

  fill();
  return [
    el("div", { "class": "filters" }, [search].concat(controls, [count])),
    el("div", { "class": "split" }, [
      el("div", { "class": "list" }, [el("table", {}, [el("thead", {}, [head]), body])]),
      detail(name, selected)
    ])
  ];
}

function maintenance() {
  return [
    el("h2", { text: "Consolidate dry run" }),
    el("pre", { text: data.maintenance.consolidate }),
    el("h2", { text: "Audit" }),
    el("pre", { text: data.maintenance.audit })
  ];
}

function render() {
  var at = route();
  var content = at.view === "overview" ? overview()
    : at.view === "maintenance" ? maintenance()
    : listView(at.view, byId[at.view].get(at.id));
  var nav = el("nav", {}, tabs.map(function (t) {
    var attrs = { href: "#" + t[0], text: t[1] };
    if (t[0] === at.view) attrs["aria-current"] = "page";
    return el("a", attrs);
  }));
  app.replaceChildren.apply(app, [
    el("h1", { text: "Soma memory report" }),
    el("div", { "class": "muted", text: data.somaHome + " · generated " + data.generatedAt + " · read-only" }),
    nav
  ].concat(content));
}

window.addEventListener("hashchange", render);
render();
`;

export function renderMemoryReportPage(data: MemoryReportData): string {
  // `<` is escaped so note text can neither close the data element nor open a tag.
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Soma memory report</title>",
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    '<main id="app"></main>',
    `<script type="application/json" id="data">${json}</script>`,
    `<script>${SCRIPT}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
