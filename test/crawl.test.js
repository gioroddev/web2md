import { after, afterEach, before, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  EmptyContentError, HttpError, ResponseTooLargeError, UnsupportedContentTypeError, fetchAndParse, fetchWithPlaywright,
  getContent, getSection, getOutline, searchInPage,
} from "../server.js";

let origin;
let server;
let cacheDir;
const originalCache = process.env.WEB2MD_CACHE_DIR;
const routes = new Map();

before(async () => {
  server = createServer((req, res) => {
    const handler = routes.get(req.url);
    if (handler) handler(req, res);
    else res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  routes.clear();
  cacheDir = await mkdtemp(join(tmpdir(), "web2md-crawl-"));
  process.env.WEB2MD_CACHE_DIR = cacheDir;
});
afterEach(async () => {
  if (originalCache === undefined) delete process.env.WEB2MD_CACHE_DIR;
  else process.env.WEB2MD_CACHE_DIR = originalCache;
  await rm(cacheDir, { recursive: true, force: true });
});
after(async () => {
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
});

function serve(path, type, body, status = 200, headers = {}) {
  routes.set(path, (_req, res) => res.writeHead(status, { "Content-Type": type, ...headers }).end(body));
  return origin + path;
}

async function connectClient() {
  const client = new Client({ name: "web2md-crawl-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server.js"], env: { WEB2MD_CACHE_DIR: cacheDir }, stderr: "pipe",
  }));
  return client;
}

it("keeps the rendered page, source, links and table cells consistent across all four stdio tools", async () => {
  let visits = 0;
  routes.set("/edition", (_req, res) => {
    res.writeHead(302, { Location: "/catalog/july#retail", "Set-Cookie": "edition=july; Path=/" }).end();
  });
  routes.set("/catalog/july", (req, res) => {
    visits++;
    if (!req.headers.cookie?.includes("edition=july")) return res.writeHead(403).end();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <base href="/catalog/docs/"><title>July catalog</title>
      <style>.inactive { display:none }</style>
      <header>July edition</header><main aria-busy="true">
      <h1>Catalog</h1><section><h2>Availability</h2><p id="stock">Loading inventory</p></section>
      <p class="inactive">Retired inventory 900</p>
      <section><h2 id="prices"><a href="#prices">Prices</a></h2><table>
        <tr><th>Item</th><th>Price</th></tr><tr><td>Map</td><td>€19.95</td></tr>
      </table></section>
      <aside><p>Includes VAT.</p><a href="../terms">Terms</a></aside>
      <ul><li><h3>Retail counter</h3><p>Open Monday</p></li></ul>
      <label>Seats <input type="number" value="7"></label>
      <select><option>Winter rate</option><option>Summer rate</option></select>
      <details><summary>Older rates</summary><p>Superseded price 55</p></details>
      <product-note><span>Pickup available</span></product-note></main>
      <footer>Updated Tuesday</footer>
      <script>
        const host = document.querySelector("product-note");
        document.querySelector("input").value = "18";
        document.querySelector("select").selectedIndex = 1;
        host.attachShadow({mode:"open"}).innerHTML="<p>Store notice: <slot></slot></p>";
        setTimeout(() => {
          document.querySelector("#stock").textContent = location.hash.slice(1) + " stock 12";
          document.querySelector("main").setAttribute("aria-busy","false");
        }, 1200);
      </script>`);
  });
  const client = await connectClient();
  try {
    assert.equal((await client.listTools()).tools.length, 4);
    async function call(name, args = {}) {
      const result = await client.callTool({ name, arguments: { url: origin + "/edition", ...args } });
      assert.ok(!result.isError, result.content[0].text);
      return result.content[0].text;
    }
    const outline = await call("web_outline");
    assert.match(outline, /Availability/);
    assert.match(outline, /- Prices \(~/);
    assert.match(outline, /- Retail counter \(~/);
    const content = await call("web_content");
    assert.ok(content.includes(`Source: ${origin}/catalog/july#retail`));
    assert.ok(content.includes(`Requested: ${origin}/edition`));
    assert.ok(content.includes(`[Terms](${origin}/catalog/terms)`));
    assert.match(content, /retail stock 12/);
    assert.match(content, /\| Map \| €19\.95 \|/);
    assert.match(content, /Includes VAT\./);
    assert.match(content, /Store notice: Pickup available/);
    assert.match(content, /Updated Tuesday/);
    assert.match(content, /Seats 18/);
    assert.match(content, /Summer rate/);
    assert.doesNotMatch(content, /Retired inventory|Loading inventory|Winter rate|Superseded price/);
    const prices = await call("web_section", { headings: "Prices" });
    assert.match(prices, /€19\.95/);
    assert.ok(prices.includes(`## [Prices](${origin}/catalog/docs/#prices)`));
    assert.match(await call("web_section", { headings: "Retail counter" }), /Open Monday/);
    assert.match(await call("web_search", { query: "retail stock" }), /Availability/);
    assert.equal(visits, 1);
  } finally {
    await client.close();
  }
});

it("preserves raw JSON values, Markdown indentation and declared text encodings in both modes", async () => {
  const json = '{"id":9007199254740993,"amount":1.2300,"tag":"a","tag":"b","name":"日本"}';
  const jsonUrl = serve("/ledger", "application/json", json);
  const md = "    indented example\n\n## Notes\n\n    sample()  \n";
  const mdUrl = serve("/notes", "text/markdown; charset=utf-8", md);
  const latin = serve("/cafe", "text/plain; charset=windows-1252", Buffer.from("Café £15", "latin1"));
  const legacyHtml = serve("/legacy", "text/html", Buffer.from('<meta charset="windows-1252"><p>Café £15</p>', "latin1"));
  for (const render of [false, true]) {
    assert.equal((await fetchAndParse(jsonUrl, render)).markdown, "```json\n" + json + "\n```");
    assert.equal((await fetchAndParse(mdUrl, render)).markdown, md);
    assert.equal((await getSection(mdUrl, "Notes", render)).content, "## Notes\n\n    sample()  ");
    assert.equal((await fetchAndParse(latin, render)).markdown, "Café £15");
    assert.equal((await fetchAndParse(legacyHtml, render)).markdown, "Café £15");
  }
});

it("enforces declared, decoded, and rendered sizes on the browser's main document", async () => {
  const limit = 2048;
  const large = "<p>" + "a".repeat(limit) + "</p>";
  const declared = serve("/declared", "text/html", large, 200, { "Content-Length": Buffer.byteLength(large) });
  const compressed = serve("/compressed", "text/html", gzipSync(large), 200, { "Content-Encoding": "gzip" });
  routes.set("/stream", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.write("a".repeat(limit));
    res.end("b");
  });
  const expanded = serve("/expanded", "text/html", '<main></main><script>document.querySelector("main").textContent="文".repeat(800)</script>');
  for (const url of [declared, compressed, origin + "/stream", expanded]) {
    await assert.rejects(() => fetchWithPlaywright(url, { maxBytes: limit }), ResponseTooLargeError);
  }
  serve("/large-style", "text/css", "/*" + "a".repeat(limit * 2) + "*/");
  const small = serve("/small", "text/html", '<link rel="stylesheet" href="/large-style"><main>Short page</main>');
  assert.match((await fetchWithPlaywright(small, { maxBytes: limit })).body, /Short page/);
});

it("waits for pending page data when the network-idle wait expires", async () => {
  routes.set("/inventory", (_req, res) => {
    setTimeout(() => res.writeHead(200, { "Content-Type": "text/plain" }).end("Available 18"), 800);
  });
  const url = serve("/store", "text/html", `<p id="count">Checking</p><script>
    fetch("/inventory").then(r => r.text()).then(text => document.querySelector("#count").textContent = text)
  </script>`);
  const result = await fetchWithPlaywright(url, { idleTimeoutMs: 50 });
  assert.match(result.body, /Available 18/);
  assert.doesNotMatch(result.body, /Checking/);
});

it("captures a rendered page when a request never finishes and reports it as pending", async () => {
  routes.set("/beacon", () => {}); // never responds, like a stuck analytics beacon
  const url = serve("/priced", "text/html", `<main><h1>Prices</h1><p id="price">Loading</p></main><script>
    document.querySelector("#price").textContent = "$0.0184 per GB";
    fetch("/beacon", { method: "POST" });
  </script>`);
  const result = await fetchWithPlaywright(url, { idleTimeoutMs: 50, graceMs: 200 });
  assert.match(result.body, /\$0\.0184 per GB/);
  assert.equal(result.pendingRequests, 1);
});

it("preserves unlabelled static text and rejects unlabelled binary documents", async () => {
  routes.set("/raw", (_req, res) => res.end("One <widget> literal\nTwo values"));
  routes.set("/binary", (_req, res) => res.end(Buffer.from("%PDF-1.7")));
  const text = await fetchAndParse(origin + "/raw", false);
  assert.equal(text.markdown, "One <widget> literal\nTwo values");
  await assert.rejects(() => fetchAndParse(origin + "/binary", false), UnsupportedContentTypeError);
});

it("rejects incomplete or unsuccessful documents without creating cache entries in either mode", async () => {
  const choices = serve("/choices", "text/html", "<p>Choose an edition</p>", 300);
  const partial = serve("/partial", "text/plain", "first", 206, { "Content-Range": "bytes 0-4/15" });
  const empty = serve("/empty", "text/html", "<title>Only a title</title><body></body>");
  const noContent = serve("/no-content", "text/html", "", 204);
  for (const render of [false, true]) {
    for (const url of [choices, partial]) await assert.rejects(() => fetchAndParse(url, render), HttpError);
    for (const url of [empty, noContent]) await assert.rejects(() => fetchAndParse(url, render), EmptyContentError);
  }
  const client = await connectClient();
  try {
    const result = await client.callTool({ name: "web_outline", arguments: { url: choices } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /HTTP 300/);
  } finally {
    await client.close();
  }
  assert.deepEqual(await readdir(cacheDir), []);
});

it("does not substitute static HTML when the browser cannot display a document", async () => {
  let visits = 0;
  routes.set("/download", (_req, res) => {
    visits++;
    res.writeHead(200, { "Content-Type": "text/html", "Content-Disposition": 'attachment; filename="guide.html"' });
    res.end("<p>Static file contents</p>");
  });
  await assert.rejects(() => fetchAndParse(origin + "/download"));
  assert.equal(visits, 1);
  assert.deepEqual(await readdir(cacheDir), []);
  assert.equal((await fetchAndParse(origin + "/download", false)).markdown, "Static file contents");
});

it("orders an overlapping refresh and reports each caller's own source fragment", async () => {
  let firstResponse;
  let signalFirstRequest;
  const started = new Promise(resolve => { signalFirstRequest = resolve; });
  let visits = 0;
  routes.set("/revision", (_req, res) => {
    res.setHeader("Content-Type", "text/markdown");
    if (++visits === 1) {
      firstResponse = res;
      signalFirstRequest();
    } else res.end("# Current edition");
  });
  const url = origin + "/revision";
  const original = fetchAndParse(url + "#one", false);
  await started;
  const shared = fetchAndParse(url + "#two", false);
  const refresh = fetchAndParse(url + "#three", false, true);
  const sameRefresh = fetchAndParse(url + "#four", false, true);
  const reader = fetchAndParse(url + "#five", false);
  firstResponse.end("# Previous edition");
  const results = await Promise.all([original, shared, refresh, sameRefresh, reader]);
  assert.deepEqual(results.map(r => r.title), ["Previous edition", "Previous edition", "Current edition", "Current edition", "Current edition"]);
  assert.deepEqual(results.map(r => new URL(r.url).hash), ["#one", "#two", "#three", "#four", "#five"]);
  const cached = await getContent(url + "#six", 100, false);
  assert.equal(cached.fromCache, true);
  assert.ok(cached.content.includes(`Source: ${url}#six`));
  assert.match(cached.content, /Current edition/);
  assert.equal(visits, 2);
});

it("keeps a newer refresh when another MCP server sharing the cache finishes an older crawl", async (t) => {
  const first = await connectClient();
  t.after(() => first.close());
  const second = await connectClient();
  t.after(() => second.close());
  let firstResponse;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  let visits = 0;
  routes.set("/shared", (_req, res) => {
    res.setHeader("Content-Type", "text/plain");
    if (++visits === 1) { firstResponse = res; signalStarted(); }
    else res.end("Updated stock 12");
  });
  const args = { url: origin + "/shared", render_js: false };
  const original = first.callTool({ name: "web_content", arguments: args });
  await started;
  try {
    const fresh = await second.callTool({ name: "web_content", arguments: { ...args, refresh: true } });
    assert.match(fresh.content[0].text, /Updated stock 12/);
  } finally {
    firstResponse.end("Original stock 10");
  }
  assert.match((await original).content[0].text, /Original stock 10/);
  const next = await first.callTool({ name: "web_content", arguments: args });
  assert.match(next.content[0].text, /Updated stock 12/);
  assert.equal(visits, 2);
});

it("keeps captions, spanning cells and literal pipes together with their data", async () => {
  const url = serve("/fares", "text/html; charset=utf-8", `<article><table></table>
    <table><caption>Fares in euros</caption><thead><tr><th colspan="2">Rail</th></tr></thead>
    <tbody><tr><td>A | B</td><td>€12</td></tr></tbody></table></article>`);
  const result = await fetchAndParse(url, false);
  assert.match(result.markdown, /<caption>Fares in euros<\/caption>/);
  assert.match(result.markdown, /<th colspan="2">Rail<\/th>/);
  assert.match(result.markdown, /<tr><td>A \| B<\/td><td>€12<\/td><\/tr>/);
});

it("returns complete heading subtrees once and respects the article boundary", async () => {
  const url = serve("/registry", "text/html", `<p>Notice</p><main><h1>Registry</h1>
    <article><h2>Codes</h2><h3>Reference</h3><p>RFC 9110</p><h3>Formats</h3>
    <table><tr><th>Code</th><th>Reason</th></tr><tr><td>200</td><td>OK</td></tr></table></article>
    <aside>Outside the article</aside><article><h2>Other</h2><h3>Reference</h3><p>Second reference</p></article>
    </main><footer>Registry footer</footer>`);
  const parent = await getSection(url, ["Codes", "Formats"], false);
  assert.equal(parent.sectionsReturned, 1);
  assert.match(parent.content, /## Codes[\s\S]*### Reference[\s\S]*RFC 9110[\s\S]*### Formats[\s\S]*\| 200 \| OK \|$/);
  assert.doesNotMatch(parent.content, /Outside|Other|footer/);
  const both = await getSection(url, "Reference", false);
  assert.equal(both.sectionsReturned, 2);
  assert.match(both.content, /RFC 9110[\s\S]*Second reference$/);
  assert.doesNotMatch(both.content, /Formats|footer/);
  assert.equal((await getSection(url, "_intro", false)).content, "Notice");
  const outline = await getOutline(url, false);
  assert.ok(outline.outline.includes(`- Codes (~${parent.tokens} tokens)`));
  assert.match((await getContent(url, 1000, false)).content, /Registry footer/);
});

it("preserves literal HTML and markup characters in MCP titles, outlines, search and body text", async t => {
  const url = serve("/tags", "text/html", `<title>&lt;table&gt; &amp;amp; *guide*</title>
    <main><h1>About &lt;table&gt;</h1><p>Literal &lt;table&gt; and R&amp;D at x&lt;y.</p>
    <pre><code>&lt;table&gt;</code></pre><table><tr><th>A</th></tr><tr><td>B</td></tr></table></main>`);
  const client = await connectClient();
  t.after(() => client.close());
  for (const [name, args] of [
    ["web_content", {}], ["web_outline", {}], ["web_section", {headings: "About <table>"}], ["web_search", {query: "<table>"}],
  ]) {
    const result = await client.callTool({ name, arguments: { url, render_js: false, ...args } });
    assert.ok(!result.isError, name);
    const text = result.content[0].text;
    assert.ok(text.includes("&lt;table&gt; &amp;amp; \\*guide\\*"), name);
    if (name === "web_content" || name === "web_section") {
      assert.match(text, /Literal &lt;table&gt; and R&amp;D at x&lt;y\./);
      assert.ok(text.includes("```\n<table>\n```"));
    }
    if (name === "web_outline") assert.match(text, /- About &lt;table&gt;/);
  }
});

it("searches visible words across inline markup and excludes link URLs and table attributes", async () => {
  const url = serve("/search", "text/html", `<article><h1>Guide</h1><h2>Technical summary</h2>
    <table><tr><th scope="row">Fish &amp; Chips</th><td><a href="/private-format-key">sea<b>food</b></a></td></tr></table>
    </article><footer>Customer service</footer>`);
  for (const term of ['scope="row"', "private-format-key", "amp;"]) {
    assert.equal((await searchInPage(url, term, false)).matchCount, 0);
  }
  for (const term of ["Fish & Chips", "seafood"]) {
    const result = await searchInPage(url, term, false);
    assert.deepEqual(result.matches.map(m => m.heading), ["Technical summary"]);
    assert.match(result.matches[0].excerpt, /Fish &amp; Chips seafood/);
  }
  const footer = await searchInPage(url, "Customer service", false);
  assert.equal(footer.matchCount, 1);
  assert.notEqual(footer.matches[0].heading, "Technical summary");
});

it("keeps highlighted lines, blank lines, indentation and standalone preformatted text", async () => {
  const fenced = "```";
  const url = serve("/code-lines", "text/html", `<style>.line {display:block}</style><main>
    <pre class="language-js"><code><div><span>first();</span><br></div><div><br></div><div>  second();<br></div></code></pre>
    <pre>100 Continue\n200 OK\n  201 Created</pre>
    <div class="highlight-source-shell"><pre>echo '${fenced}'\n\tfinish</pre></div>
    <pre><code><span class="line">this</span><span class="line">that</span></code></pre></main>`);
  for (const render of [true, false]) {
    const { markdown } = await fetchAndParse(url, render);
    assert.ok(markdown.includes(`${fenced}js\nfirst();\n\n  second();\n${fenced}`));
    assert.ok(markdown.includes(`${fenced}\n100 Continue\n200 OK\n  201 Created\n${fenced}`));
    assert.ok(markdown.includes("````shell\necho '```'\n\tfinish\n````"));
    if (render) assert.ok(markdown.includes(`${fenced}\nthis\nthat\n${fenced}`));
  }
});

it("reports visible form values, hints and separate labels in rendered and static documents", async () => {
  const url = serve("/controls", "text/html", `<form>
    <label>Color <input type="color" value="#563d7c"></label><label>Volume <input type="range" min="0" max="10" value="3"></label>
    <label for="town">City</label><input id="town" placeholder="Type a city" disabled>
    <label for="zip">ZIP</label><input id="zip" value="00123" readonly>
    <label>Comments<textarea>Line one\nLine two</textarea></label>
    <label>Upload <input type="file"></label><label><input type="checkbox" checked> Active</label>
    <label>Plan <select><option>Monthly</option><option>Annual</option></select></label>
    <label>Account <select><option hidden selected>Choose an account</option><option>Premium</option></select></label>
    <label>Zones <select multiple><optgroup label="North"><option selected>A1</option><option disabled>A2</option></optgroup></select></label>
    <label>Code <input type="password" value="do-not-disclose"></label><input type="hidden" value="invisible-record">
    <input list="cities" aria-label="City search"><datalist id="cities"><option>Undisplayed city</option></datalist>
    <button aria-label="Previous page"><svg></svg></button>
    <script>document.querySelector('[type=range]').value='7';document.querySelector('select').selectedIndex=1;</script></form>`);
  for (const render of [false, true]) {
    const { markdown } = await fetchAndParse(url, render);
    assert.ok(markdown.includes(`Color #563d7c\n\nVolume ${render ? 7 : 3} (range 0–10)`));
    assert.match(markdown, /City \(placeholder: Type a city\) \(disabled\)\n\nZIP 00123 \(read-only\)/);
    assert.match(markdown, /Comments Line one {2}\nLine two/);
    assert.match(markdown, /Upload No file chosen/);
    assert.ok(markdown.includes("\\[x\\] Active"));
    assert.ok(markdown.includes(`Plan ${render ? "Annual" : "Monthly"}`));
    assert.match(markdown, /Account Choose an account/);
    assert.doesNotMatch(markdown, /Premium/);
    assert.ok(markdown.includes("Zones North  \n\\[x\\] A1  \n\\[ \\] A2 (disabled)"));
    assert.match(markdown, /City search/);
    assert.match(markdown, /Previous page/);
    assert.doesNotMatch(markdown, /do-not-disclose|invisible-record|Undisplayed city/);
  }
});

it("uses a publisher's icon label and describes the observed colors of an unlabeled glyph row", async () => {
  const url = serve("/indicators", "text/html", `<style>
    i::before {content:"\\f005";color:rgb(230,206,49)} i:last-child::before {color:rgb(203,203,203)}
    </style><main><h1>Indicators</h1><p><i></i><i></i><i></i></p>
    <p aria-label="Two seats available"><i></i><i></i><i></i></p></main>`);
  const { markdown } = await fetchAndParse(url);
  assert.match(markdown, /3 unlabeled icons\. CSS colors in source order: 2 × rgb\(230, 206, 49\), 1 × rgb\(203, 203, 203\)/);
  assert.equal(markdown.match(/unlabeled icons/g).length, 1);
  assert.match(markdown, /Two seats available/);
  assert.doesNotMatch(markdown, /rating|stars/i);
});

it("preserves separated dashboard labels, named actions, visible frames and toggle states", async () => {
  const url = serve("/dashboard-labels", "text/html", `<style>
    .row{display:flex;gap:12px}.stack{display:grid}.upper{text-transform:uppercase}.transparent{opacity:0}
    </style><main><h1>Overview</h1>
    <div class="row"><span>Requirements</span><span>62</span><span>69</span></div>
    <div class="stack"><span>Current price</span><b>$79</b></div><p class="upper">passed</p>
    <svg width="200" height="80" aria-label="Status"><text x="0" y="15"><tspan class="line">FAIL</tspan><tspan class="line">43.8%</tspan></text>
      <text x="40" y="45">0.2</text><text x="90" y="45">0.4</text><text style="opacity:0">invisible axis</text>
      <a href="/data"><text x="0" y="70">View data</text></a><desc>Share of findings</desc></svg>
    <a href="/report"><svg width="20" height="20"><path d="M0 0h12v12Z"/></svg><span class="transparent">Open report</span></a>
    <a href="/home" aria-label="Go home"><svg aria-label="Brand" width="18" height="18"></svg></a>
    <a href="/contact"><div>Contact</div><div>our team</div></a>
    <nav><a href="/previous" style="display:inline-block;margin-right:10px"><div>Previous</div></a><a href="/next" style="position:relative;display:inline-block"><div>Next</div><div style="position:absolute;inset:0">Next</div></a></nav>
    <div style="display:flex"><button aria-pressed="false">Monthly</button><button aria-pressed="true">Annual</button></div>
    <button role="tab" aria-selected="true">Overview</button>
    <details open><summary>One section</summary><p>First item</p></details><details><summary>Next section</summary><p>Closed item</p></details>
    <iframe src="/pixel" width="1" height="1" style="border:0" title="Tracking frame"></iframe>
    <iframe src="/tour" title="Product tour"></iframe></main>`);
  const { markdown } = await fetchAndParse(url);
  assert.match(markdown, /Requirements 62 69/);
  assert.match(markdown, /Current price {2}\n\*\*\$79\*\*/);
  assert.match(markdown, /PASSED/);
  assert.match(markdown, /Status · FAIL 43\.8% · 0\.2 · 0\.4/);
  assert.ok(markdown.includes(`[View data](${origin}/data) · Share of findings`));
  assert.ok(markdown.includes(`[Open report](${origin}/report)`));
  assert.ok(markdown.includes(`[Go home](${origin}/home)`));
  assert.ok(markdown.includes(`[Contact our team](${origin}/contact)`));
  assert.ok(markdown.includes(`[Previous](${origin}/previous) [Next](${origin}/next)`));
  assert.match(markdown, /Monthly \(not pressed\) Annual \(pressed\)/);
  assert.match(markdown, /Overview \(selected\)/);
  assert.match(markdown, /One section\n\nFirst item\n\nNext section/);
  assert.ok(markdown.includes(`[Product tour](${origin}/tour)`));
  assert.doesNotMatch(markdown, /Closed item|Tracking frame|invisible axis/);
});

it("preserves the display size and link of a scaled icon", async () => {
  serve("/logo.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480"><circle r="200"/></svg>');
  const url = serve("/small-icon", "text/html", '<p>Status <a href="/account"><img alt="Account" style="width:20px;height:20px" src="/logo.svg" data-extra="unused"></a></p>');
  const { markdown } = await fetchAndParse(url);
  assert.ok(markdown.includes(`[<img src="${origin}/logo.svg" alt="Account" width="20" height="20">](${origin}/account)`));
  assert.doesNotMatch(markdown, /data-extra/);
});

it("reads a section revealed by scrolling and preserves the initial viewport and closed sections", async () => {
  const url = serve("/late-section", "text/html", `<main><h1>Tour</h1><p id="position">At the top</p>
    <div style="height:1800px"></div><section style="opacity:0"><h2>Book a demo</h2><p>Pick a time</p></section>
    <section style="opacity:0"><h2>Unreleased offer</h2></section><details><summary>Archive</summary><h2>Old offer</h2></details>
    <script>const section=document.querySelector("section");
      new IntersectionObserver(entries=>{
        if(entries[0].isIntersecting) section.style.opacity=1;
      }).observe(section);
      addEventListener("scroll",()=>document.querySelector("#position").textContent=scrollY?"Scrolled away":"At the top");
    </script></main>`);
  const { markdown } = await fetchAndParse(url);
  assert.match(markdown, /## Book a demo\n\nPick a time/);
  assert.match(markdown, /At the top/);
  assert.doesNotMatch(markdown, /Unreleased offer|Old offer|Scrolled away/);
});

it("keeps every drawn chart point with its trace and excludes hidden and out-of-range data", async () => {
  const url = serve("/plot", "text/html", `<h1>Trend</h1>
    <div class="js-plotly-plot"><svg width="120" height="100">
      <g class="pielayer"><g class="trace"><g class="slice"><path class="surface"/><path class="surface"/><path class="surface"/></g></g></g>
      <g class="barlayer"><g class="trace"><g class="point"><path/><path/></g></g></g>
      <g class="scatterlayer"><g class="trace"><g class="points"><path class="point"/><path class="point"/><path class="point"/></g></g>
      <g class="trace" style="display:none"><g class="points"><path class="point"/></g></g></g>
    </svg></div><script>
      const plot = document.querySelector(".js-plotly-plot");
      plot.data = [{name:"Status"}, {name:"By size"}, {name:"Daily"}, {name:"Disabled"}];
      const axis = {type:"linear", range:[0,10], _length:100, c2p:x=>x*10, c2d:x=>x};
      plot._fullLayout = {xaxis:axis, yaxis:axis};
      function bind(group, type, index, points, extra = {}) {
        const trace = {type, index, xaxis:"x", yaxis:"y", visible:true, ...extra};
        points[0].trace = trace;
        group.__data__ = points;
        [...group.querySelectorAll("path")].forEach((mark, i) => { mark.__data__ = points[i]; });
      }
      const groups = plot.querySelectorAll("g.trace");
      bind(groups[0], "pie", 0, [{label:"Pass",v:7},{label:"Manual",v:2},{label:"Muted",v:99,hidden:true}]);
      bind(groups[1], "bar", 1, [{p:2,s:3,b:0},{p:4,s:8,b:5}], {orientation:"h"});
      bind(groups[2], "scatter", 2, [{x:1,y:2},{x:2,y:7},{x:90,y:99}]);
      bind(groups[3], "scatter", 3, [{x:5,y:9}]);
    </script>`);
  const { markdown } = await fetchAndParse(url);
  assert.match(markdown, /Plotted values \(Status\)[\s\S]*\| Pass \| 7 \|\n\| Manual \| 2 \|/);
  assert.match(markdown, /Plotted values \(By size\)[\s\S]*\| 3 \| 2 \|\n\| 8 \| 4 \|/);
  assert.match(markdown, /Plotted values \(Daily\)[\s\S]*\| 1 \| 2 \|\n\| 2 \| 7 \|/);
  assert.doesNotMatch(markdown, /Muted|Disabled|\b99\b/);
});

it("keeps fixed-width plain text literal and recognizes explicitly named Markdown documents", async () => {
  const text = "Code     Result\n200      OK\n# a literal comment\n<table>   &amp;\n```\n";
  const url = serve("/registry.txt", "text/plain", text);
  const guide = serve("/guide.md", "text/plain", "# Guide\n\n## Setup\n\nInstructions");
  for (const render of [false, true]) {
    const content = await getContent(url, 1000, render);
    assert.ok(content.content.endsWith("````text\n" + text + "````"));
    assert.ok((await getSection(url, "_intro", render)).content.endsWith("````text\n" + text + "````"));
    assert.equal((await getOutline(url, render)).sectionCount, 1);
    assert.equal((await getSection(guide, "Setup", render)).content, "## Setup\n\nInstructions");
  }
});
