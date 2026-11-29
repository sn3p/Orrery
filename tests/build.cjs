const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const webpack = require("webpack");
const config = require("./webpack-fixture.cjs");

// webpack-cli writes JSON stats only after compilation and asset emission.
// A file may briefly contain partial JSON while that report is being written.
function completedBuild(filename, previousHash) {
  let stats;
  try { stats = JSON.parse(fs.readFileSync(filename, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
  assert.equal(stats.errorsCount, 0, JSON.stringify(stats.errors));
  return stats.hash && stats.hash !== previousHash ? stats : null;
}

(async () => {
  const directory = path.resolve(".context/build-test");
  fs.mkdirSync(directory, { recursive: true });
  const entry = path.join(directory, "entry.js");
  const css = path.join(directory, "probe.css");
  const json = path.join(directory, "probe.json");
  fs.writeFileSync(json, '[ { "value": 1 } ]\n');
  fs.writeFileSync(entry, 'import "./probe.css";\nimport jsonURL from "./probe.json";\nwindow.jsonURL = jsonURL;\nwindow.buildProbe = "initial";\n');
  fs.writeFileSync(css, '.build-probe {\n  color: rgb(255, 0, 0);\n  padding: 0px 0px 0px 0px;\n}\n');
  const options = output => ({ ...config, entry, output: { ...config.output, path: output },
    performance: { hints: false }, stats: "errors-only" });
  const originalEnv = process.env.NODE_ENV;
  try {
    for (const [mode, environment] of [["development", "production"], ["production", "development"],
      [undefined, "development"], ["none", "production"]]) {
      process.env.NODE_ENV = environment;
      const output = path.join(directory, mode || "default");
      const compiler = webpack({ ...options(output), ...(mode ? { mode } : {}) });
      const stats = await new Promise((resolve, reject) => compiler.run((error, stats) =>
        compiler.close(() => error ? reject(error) : resolve(stats))));
      assert(!stats.hasErrors(), stats.toString("errors-only"));
      assert.equal(fs.readFileSync(path.join(output, "data/probe.json"), "utf8"), fs.readFileSync(json, "utf8"),
        "JSON is emitted once at its stable URL with unchanged bytes");
      assert.equal([...stats.compilation.modules].find(module => module.resource === json).type, "asset/resource");
      const production = mode === "production" || mode === undefined;
      assert.equal(stats.compilation.getAsset("bundle.js").info.minimized === true, production,
        `${mode || "default"} JS ignores NODE_ENV=${environment}`);
      const outputCSS = fs.readFileSync(path.join(output, "main.css"), "utf8");
      assert.equal(outputCSS.includes("rgb(255, 0, 0)"), !production,
        `${mode || "default"} CSS uses the same webpack mode as JS`);
      assert.equal(outputCSS.includes("0px 0px 0px 0px"), !production);
    }
  } finally {
    if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv;
  }

  // Exercise the user's watch command and real rebuilds without editing source.
  const output = path.join(directory, "watch");
  fs.rmSync(output, { recursive: true, force: true });
  const wrapper = path.join(directory, "webpack.cjs");
  const watchStats = path.join(directory, "watch-stats.json");
  fs.rmSync(watchStats, { force: true });
  fs.writeFileSync(wrapper, `const base = require(${JSON.stringify(path.resolve("tests/webpack-fixture.cjs"))});\n`
    + `module.exports = { ...base, entry: ${JSON.stringify(entry)}, output: { ...base.output, path: ${JSON.stringify(output)} }, stats: { all: false, hash: true, errors: true, errorsCount: true } };\n`);
  const child = spawn(process.execPath, [require.resolve("webpack-cli/bin/cli.js"), "--mode", "development", "--watch", "--config", wrapper, "--json", watchStats], {
    env: { ...process.env, NODE_ENV: "production" }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  let log = "";
  child.stdout.on("data", data => log += data); child.stderr.on("data", data => log += data);
  const closed = new Promise(resolve => child.on("exit", resolve));
  async function until(test) {
    const end = Date.now() + 30000;
    while (!test()) {
      if (child.exitCode !== null || Date.now() > end) throw new Error(`Watch failed: ${log}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  let watchHash;
  const waitForCompilation = async () => {
    let stats;
    await until(() => (stats = completedBuild(watchStats, watchHash)));
    watchHash = stats.hash;
  };
  const contains = (filename, text) => fs.existsSync(path.join(output, filename))
    && fs.readFileSync(path.join(output, filename), "utf8").includes(text);
  try {
    await waitForCompilation();
    assert(contains("bundle.js", "initial") && contains("main.css", "rgb(255, 0, 0)"));
    fs.writeFileSync(entry, 'import "./probe.css";\nimport jsonURL from "./probe.json";\nwindow.jsonURL = jsonURL;\nwindow.buildProbe = "watch edit";\n');
    await waitForCompilation();
    assert(contains("bundle.js", "watch edit"));
    fs.writeFileSync(css, '.build-probe {\n  color: rgb(0, 255, 0);\n  padding: 0px 0px 0px 0px;\n}\n');
    await waitForCompilation();
    assert(contains("main.css", "rgb(0, 255, 0)"));
    assert(contains("main.css", "0px 0px 0px 0px"), "Watch keeps CSS readable after rebuild");
    fs.writeFileSync(json, '[ { "value": 2 } ]\n');
    await waitForCompilation();
    assert(contains("data/probe.json", '"value": 2'));
    assert.equal(fs.readFileSync(path.join(output, "data/probe.json"), "utf8"), fs.readFileSync(json, "utf8"));
    assert(contains("bundle.js", "eval("), "Watch keeps webpack development output after rebuild");
  } finally {
    process.kill(-child.pid, "SIGTERM"); await closed;
    fs.writeFileSync(path.join(directory, "watch.log"), log);
  }
  // Exercise the actual app watch command as well as the retained test compiler oracle.
  execFileSync(process.execPath, ["scripts/build.cjs"], { stdio: "pipe" });
  const assertRetained = () => require("./site-assets.cjs")("dist");
  assertRetained();
  for (const clean of ["--output-clean", "--no-output-clean"]) {
    assert.throws(() => execFileSync(process.execPath, [require.resolve("webpack-cli/bin/cli.js"),
      "--config", "webpack.app.config.cjs", "--mode", "development", "--watch", clean],
    { stdio: "pipe", timeout: 15000 }), /Watch does not accept --output-clean overrides/);
    assertRetained();
  }
  // Watch may start after an older preview build or a configured deployment.
  fs.mkdirSync("dist/next", { recursive: true });
  fs.writeFileSync("dist/next/index.html", "<title>Retired preview</title>");
  const retainedPin = "dist/data/retained-watch-pin.json";
  fs.mkdirSync(path.dirname(retainedPin), { recursive: true });
  fs.writeFileSync(retainedPin, "retained configured data");
  fs.writeFileSync("dist/next/stale-chunk.js", "retired chunk");
  fs.writeFileSync("dist/bundle.js", "retired root");
  fs.writeFileSync("dist/main.css", "retired styles");
  fs.writeFileSync("dist/data/catalog.json", "retired catalogue");
  const rootAssets = Object.fromEntries(fs.readdirSync("dist/assets").map(name =>
    [name, fs.readFileSync(path.join("dist/assets", name))]));
  const assertRootAssets = () => { for (const [name, bytes] of Object.entries(rootAssets))
    assert.deepEqual(fs.readFileSync(path.join("dist/assets", name)), bytes, "Current cached chunk retained: " + name); };
  const watchEntry = path.join(directory, "promoted-watch.js");
  fs.writeFileSync(watchEntry, 'import ' + JSON.stringify(path.resolve("src/unified/index.js")) + '; window.promotionWatchFirst = true;');
  const promotedStats = path.join(directory, "promoted-stats.json");
  fs.rmSync(promotedStats, { force: true });
  // Hold one real HTML write open to reproduce JS appearing before HTML is ready.
  const holdHTML = path.join(directory, "hold-html");
  fs.rmSync(holdHTML, { force: true });
  const delayModule = path.join(directory, "delay-html.cjs");
  fs.writeFileSync(delayModule, `
    const fs = require('node:fs');
    const write = fs.writeFile;
    fs.writeFile = function(file, ...args) {
      if (file !== ${JSON.stringify(path.resolve("dist/index.html"))} || !fs.existsSync(${JSON.stringify(holdHTML)})) {
        return write.call(this, file, ...args);
      }
      const callback = args.at(-1);
      write.call(this, file, '', error => {
        if (error) return callback(error);
        const release = () => fs.existsSync(${JSON.stringify(holdHTML)})
          ? setTimeout(release, 10) : write.call(fs, file, ...args);
        release();
      });
    };
  `);
  const promotedWatch = spawn("npm", ["run", "watch", "--", "--entry", watchEntry, "--json", promotedStats], {
    env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --require=${JSON.stringify(delayModule)}` },
    stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  let promotedLog = "";
  promotedWatch.stdout.on("data", data => promotedLog += data);
  promotedWatch.stderr.on("data", data => promotedLog += data);
  const watchExit = new Promise(resolve => promotedWatch.on("exit", resolve));
  async function untilWatched(test) {
    const end = Date.now() + 30000;
    while (!test()) {
      if (promotedWatch.exitCode !== null || Date.now() > end) throw new Error("Promoted watch failed: " + promotedLog);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const emittedMarker = marker => {
    const assets = fs.existsSync("dist/assets") ? fs.readdirSync("dist/assets").filter(name => name.endsWith(".js")) : [];
    return assets.some(name => fs.readFileSync(path.join("dist/assets", name), "utf8").includes(marker));
  };
  let promotedHash;
  const waitForWatch = async () => {
    let stats;
    await untilWatched(() => (stats = completedBuild(promotedStats, promotedHash)));
    promotedHash = stats.hash;
  };
  const favicon = path.resolve("src/unified/favicon.svg");
  let faviconBytes = null;
  try {
    await waitForWatch();
    assert(emittedMarker('promotionWatchFirst'));
    assertRetained();
    assertRootAssets();
    assert.equal(fs.readFileSync(retainedPin, "utf8"), "retained configured data");
    fs.writeFileSync(holdHTML, 'hold');
    fs.appendFileSync(watchEntry, '\nwindow.promotionWatchSecond = true;');
    await untilWatched(() => emittedMarker('promotionWatchSecond') && fs.readFileSync('dist/index.html', 'utf8') === '');
    assert.throws(assertRetained, /Orrery/, 'The former JS-marker wait reaches incomplete HTML');
    assert.equal(completedBuild(promotedStats, promotedHash), null, 'No completed build while HTML is withheld');
    fs.rmSync(holdHTML);
    await waitForWatch();
    assert(emittedMarker('promotionWatchSecond'));
    assertRetained();
    assertRootAssets();
    assert.equal(fs.readFileSync(retainedPin, "utf8"), "retained configured data");
    assert.match(fs.readFileSync("dist/index.html", "utf8"), /<title>Orrery<\/title>/);
    assert(!fs.readFileSync("dist/index.html", "utf8").includes("bundle.js"));
    assert(!fs.existsSync("dist/next/index.html"), "Watch does not restore the retired preview entry");
    // A favicon-only edit must reach the page; the HTML plugin's cache once kept the old icon.
    faviconBytes = fs.readFileSync(favicon);
    fs.writeFileSync(favicon, Buffer.concat([faviconBytes, Buffer.from("<!-- watch probe -->\n")]));
    await waitForWatch();
    {
      const href = fs.readFileSync("dist/index.html", "utf8").match(/href="(assets\/favicon\.[a-f0-9]+\.svg)"/)?.[1];
      assert(href && fs.existsSync(path.join("dist", href))
        && fs.readFileSync(path.join("dist", href), "utf8").includes("watch probe"));
    }
    assertRetained();
  } finally {
    fs.rmSync(holdHTML, { force: true });
    if (faviconBytes) fs.writeFileSync(favicon, faviconBytes);
    process.kill(-promotedWatch.pid, "SIGTERM"); await watchExit;
    fs.rmSync(retainedPin, { force: true });
    fs.writeFileSync(path.join(directory, "promoted-watch.log"), promotedLog);
  }
  console.log("Build modes follow webpack rather than stale NODE_ENV; npm watch rebuilds readable JS, CSS and native JSON assets.");
})().catch(error => { console.error(error); process.exitCode = 1; });
