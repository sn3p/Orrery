const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startServer } = require("./dev-server-process.cjs");

// Predicates polled while the document may be reloading: an unaccepted edit and
// a watched static file both reload it. In the new document, before its bundle
// has run, there is no probe; a bare identifier would throw there and reject
// the wait instead of polling on.
const probe = {
  value: text => window.previewProbe?.value === text,
  reloaded: previous => !!window.previewProbe?.reloaded && window.previewProbe.documentId !== previous,
  retained: () => !!window.previewProbe?.reloaded,
  sceneComplete: () => !!window.previewProbe?.app.catalogLoader?.sceneComplete(),
};

async function run({ browser, name, application = "unified", output: artifactDirectory,
  catalogConfig = process.env.CATALOG_CONFIG, renderer = "pixi", command = "serve:next" }) {
  const selection = catalogConfig && JSON.parse(fs.readFileSync(catalogConfig, "utf8"));
  const directory = artifactDirectory || path.resolve(selection ? ".context/pr3/browser/dev" : ".context/next-preview/dev");
  fs.mkdirSync(directory, { recursive: true });
  const value = path.join(directory, "value.js"), entry = path.join(directory, "entry.js");
  fs.writeFileSync(value, 'export default "initial";\n');
  fs.writeFileSync(entry, `
    import { app } from ${JSON.stringify(path.resolve("src/unified/index.js"))};
    import value from "./value.js";
    window.previewProbe = { app, value, documentId: crypto.randomUUID() };
    module.hot.accept("./value.js", () => { window.previewProbe.value = value; });
  `);
  // Run the documented command on a dynamically assigned port. Add only a
  // test probe; actual preview HTML/styles, output paths and dev options apply.
  const server = startServer("npm", ["run", command, "--", "--host", "127.0.0.1", "--port", "0",
    "--no-open", "--entry", entry], { logFile: path.join(directory, "server.log"),
    env: { ...process.env, CATALOG_CONFIG: catalogConfig || "" } });
  const { child } = server;
  async function until(test) {
    const deadline = Date.now() + 30000;
    while (!test()) {
      if (child.exitCode !== null || Date.now() >= deadline) throw new Error(`Preview dev server failed: ${server.log}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    await until(() => /http:\/\/127\.0\.0\.1:\d+\//.test(server.log));
    const base = server.log.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
    const page = await browser.newPage();
    const requests = [];
    page.on("request", request => requests.push(request.url()));
    if (!selection) await require("./default-catalog-route.cjs").routeDefaultCatalog(page);
    const errors = [], hotChunks = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    page.on("response", response => {
      if (/\.hot-update\.js$/.test(new URL(response.url()).pathname)) hotChunks.push(response.status());
    });
    await page.goto(`${base}?renderer=${renderer}`);
    await page.waitForFunction(probe.value, "initial");
    assert.equal(await page.title(), "Orrery");
    const documentId = await page.evaluate(() => previewProbe.documentId);
    for (const text of ["first edit", "second edit"]) {
      fs.writeFileSync(value, `export default ${JSON.stringify(text)};\n`);
      await page.waitForFunction(probe.value, text);
      assert.equal(await page.evaluate(() => previewProbe.documentId), documentId, "Accepted edit stays on the current document");
    }
    assert(hotChunks.length >= 2 && hotChunks.every(status => status === 200));
    fs.appendFileSync(entry, "\nwindow.previewProbe.reloaded = true;\n");
    await page.waitForFunction(probe.reloaded, documentId);
    await page.waitForFunction(() => Number(document.querySelector("#orrery-count")?.textContent.replaceAll("\u202f", "")) > 0);
    if (selection) {
      await page.waitForFunction(probe.sceneComplete);
      assert.equal(await page.evaluate(() => previewProbe.app.catalogLoader.source.sourceId), selection.pin.sha256);
    }
    if (!selection) {
      await page.waitForFunction(probe.sceneComplete);
      assert(requests.includes(require("./default-catalog-route.cjs").latestURL));
      assert(!requests.some(url => url.endsWith('/data/catalog.json')), "Default development never fetches the legacy bundle");
      assert.equal(await page.evaluate(() => previewProbe.app.catalogLoader.source.mode), "indexed");
    }
    assert.equal(await page.locator("#orrery canvas").count(), 1);
    assert.equal(await page.locator(".orrery-options").count(), 1);
    await page.reload();
    await page.waitForFunction(probe.retained);
    if (selection) {
      await page.waitForFunction(probe.sceneComplete);
      assert.equal(await page.evaluate(() => previewProbe.app.catalogLoader.source.sourceId), selection.pin.sha256);
    }
    await page.screenshot({ path: path.join(directory, "after-updates.png") });
    // Read the document before dist changes below: the dev server watches that
    // static directory and reloads the page, destroying an evaluation in flight.
    const icons = await page.$$eval('link[rel="icon"]', links => links.map(link => [link.href, link.type]));
    // Retired HTML and payloads cannot leak through the disk fallback.
    const retired = ['next/index.html', 'next/stale-chunk.js', 'bundle.js', 'main.css', 'data/catalog.json'];
    const previous = new Map(retired.map(name => [name, fs.existsSync('dist/' + name) ? fs.readFileSync('dist/' + name) : null]));
    const directories = ['dist/next', 'dist/data'].filter(name => !fs.existsSync(name));
    for (const name of retired) {
      fs.mkdirSync(path.dirname('dist/' + name), { recursive: true });
      fs.writeFileSync('dist/' + name, 'Stale public payload');
    }
    try {
      for (const suffix of ['next', 'next/', ...retired]) {
        const response = await page.request.get(base + suffix + "?renderer=" + renderer + "&extra=a%20b");
        assert.equal(response.status(), 404, 'Retired path: ' + suffix);
      }
    } finally {
      for (const [name, bytes] of previous) {
        if (bytes !== null) fs.writeFileSync('dist/' + name, bytes);
        else fs.rmSync('dist/' + name, { force: true });
      }
      for (const directory of directories) fs.rmdirSync(directory);
    }
    // The page links its own icons; the dev server no longer stubs /favicon.ico.
    assert.deepEqual(icons.map(([, type]) => type).sort(), ["image/png", "image/svg+xml"]);
    for (const [href, type] of icons) {
      const response = await page.request.get(href);
      assert.equal(response.status(), 200, href);
      assert.equal(response.headers()["content-type"].split(";")[0], type, href);
    }
    assert.deepEqual(errors, []);
    console.log("Actual development command serves root, rejects old preview entries, applies hot chunks and reloads unaccepted edits.");
  } finally {
    await server.stop();
  }
}

module.exports = { run, probe };
if (require.main === module) require("./standalone.cjs").run(run, { chromiumOnly: true });
