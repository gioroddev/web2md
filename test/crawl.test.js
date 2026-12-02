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
  getContent, getSection,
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
