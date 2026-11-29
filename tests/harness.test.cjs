const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const cli = require.resolve('@playwright/test/cli');
const { build } = require('./support.cjs');
const { copyPrepared, inventory, sourceFingerprint } = require('./fixture-builds.cjs');
const { plan } = require('./ci-policy.cjs');
fs.mkdirSync('.context', { recursive: true });

test('an unavailable WebGL probe is retried before the legacy requirement fails', async () => {
  const { run } = require('./browser-environment.cjs');
  const unavailable = [{ type: 'webgl', available: false }, { type: 'webgl2', available: false }];
  const ready = [
    { type: 'webgl', available: true, renderer: 'llvmpipe', precision: 23 },
    { type: 'webgl2', available: true, renderer: 'llvmpipe', precision: 23 },
  ];
  const results = [unavailable, ready];
  const pages = [];
  const browser = {
    version: () => '155.0',
    async newPage() {
      const contexts = results.shift();
      const page = { closed: false, async evaluate() { return contexts; }, async close() { page.closed = true; } };
      pages.push(page);
      return page;
    },
  };
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-webgl-probe-'));
  try {
    await run({ browser, name: 'firefox', output, graphics: 'mesa', pause: async () => {} });
    assert.equal(pages.length, 2);
    assert.equal(pages.every(page => page.closed), true);
    const report = JSON.parse(fs.readFileSync(path.join(output, 'firefox.json'), 'utf8'));
    assert.equal(report.contexts[0].available, true);
    assert.equal(report.graphics, 'mesa');
  } finally { fs.rmSync(output, { recursive: true, force: true }); }
});

test('a persistently unavailable WebGL probe still fails the legacy requirement', async () => {
  const { run } = require('./browser-environment.cjs');
  const unavailable = [{ type: 'webgl', available: false }, { type: 'webgl2', available: false }];
  let opened = 0;
  const browser = {
    version: () => '155.0',
    async newPage() {
      opened += 1;
      return { async evaluate() { return unavailable; }, async close() {} };
    },
  };
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-webgl-probe-'));
  try {
    await assert.rejects(
      run({ browser, name: 'firefox', output, graphics: 'mesa', pause: async () => {} }),
      /firefox: WebGL is required by the legacy browser tests/);
    assert.equal(opened, 3);
  } finally { fs.rmSync(output, { recursive: true, force: true }); }
});

test('firefox launch forces WebGL on', () => {
  const previous = process.env.ORRERY_TEST_GRAPHICS;
  delete process.env.ORRERY_TEST_GRAPHICS;
  try {
    const options = require('./browsers.cjs').launchOptions('firefox');
    assert.deepEqual(options.firefoxUserPrefs, {
      'webgl.disabled': false,
      'webgl.force-enabled': true,
      'webgl.enable-webgl2': true,
    });
  } finally {
    if (previous === undefined) delete process.env.ORRERY_TEST_GRAPHICS;
    else process.env.ORRERY_TEST_GRAPHICS = previous;
  }
});

test('every runner entry imports without starting a standalone process', () => {
  for (const suite of ['assets', 'next', 'unified', 'gpu', 'rendering', 'options-browser',
    'benchmark', 'scheduling', 'ui', 'next-dev', 'benchmark-clone', 'browser-environment', 'catalog-suite', 'three', 'three-benchmark', 'switching', 'startup-switching', 'default-catalog']) {
    assert.equal(typeof require(`./${suite}.cjs`).run, 'function', suite);
  }
});

test('in-process app routes serve files and reject directory or missing paths', async t => {
  const root = fs.mkdtempSync(path.resolve('.context/route-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(path.join(root, 'index.html'), '<title>Fixture</title>');
  fs.writeFileSync(path.join(root, 'assets', 'main.js'), 'fixture');
  let handler;
  await require('./route-files.cjs').routeFiles({
    route: async (pattern, callback) => { assert.equal(pattern, 'https://orrery.test/**'); handler = callback; },
  }, root);
  const request = async pathname => {
    let response;
    await handler({ request: () => ({ url: () => 'https://orrery.test' + pathname }),
      fulfill: async options => { response = options; if (options.path) fs.readFileSync(options.path); },
    });
    return response;
  };
  for (const prefix of ['', '/Orrery']) {
    assert.equal((await request(prefix + '/')).path, path.join(root, 'index.html'));
    const script = await request(prefix + '/assets/main.js');
    assert.equal(script.path, path.join(root, 'assets/main.js'));
    assert.equal(script.contentType, 'text/javascript');
    for (const pathname of ['/assets', '/assets/', '/missing.js']) {
      assert.deepEqual(await request(prefix + pathname), { status: 404 });
    }
  }
});

test('prepared build boundary rejects absent, corrupt, stale and wrong-variant artifacts', async () => {
  const root = fs.mkdtempSync(path.resolve('.context/test-fixtures-probe-'));
  const previous = process.env.ORRERY_PREBUILT_FIXTURES;
  process.env.ORRERY_PREBUILT_FIXTURES = root;
  try {
    const output = path.join(root, 'consumer');
    await assert.rejects(build('./tests/browser.js', output), /ENOENT/);
    const fixture = path.join(root, 'unified/gpu');
    fs.mkdirSync(fixture, { recursive: true });
    fs.writeFileSync(path.join(fixture, 'bundle.js'), 'verified fixture');
    const manifest = { version: 1, source: sourceFingerprint(), fixtures: { 'unified/gpu': inventory(fixture) } };
    const save = () => fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
    save();
    await build('./tests/browser.js', output, { application: 'unified' });
    assert.equal(fs.readFileSync(path.join(output, 'bundle.js'), 'utf8'), 'verified fixture');
    fs.writeFileSync(path.join(output, 'bundle.js'), 'consumer mutation');
    await build('./tests/browser.js', output, { application: 'unified' });
    assert.equal(fs.readFileSync(path.join(output, 'bundle.js'), 'utf8'), 'verified fixture');
    await assert.rejects(build('./tests/browser.js', output, { application: 'legacy' }), /No prepared fixture/);
    await assert.rejects(build('./unknown.js', output), /No prepared fixture/);
    assert.throws(() => copyPrepared('catalog', output), /Missing prepared fixture/);
    const catalog = path.join(root, 'catalog/catalog-indexed');
    fs.mkdirSync(catalog, { recursive: true });
    fs.writeFileSync(path.join(catalog, 'bundle.js'), 'verified catalogue entry');
    manifest.fixtures.catalog = inventory(path.join(root, 'catalog')); save();
    copyPrepared('catalog', output);
    fs.writeFileSync(path.join(output, 'catalog-indexed/bundle.js'), 'consumer mutation');
    copyPrepared('catalog', output);
    assert.equal(fs.readFileSync(path.join(output, 'catalog-indexed/bundle.js'), 'utf8'), 'verified catalogue entry');
    fs.appendFileSync(path.join(catalog, 'bundle.js'), 'corrupt');
    assert.throws(() => copyPrepared('catalog', output), /Prepared fixture changed/);
    fs.appendFileSync(path.join(fixture, 'bundle.js'), 'corrupt');
    await assert.rejects(build('./tests/browser.js', output), /Prepared fixture changed/);
    manifest.source = 'different revision'; save();
    await assert.rejects(build('./tests/browser.js', output), /different source/);
  } finally {
    if (previous === undefined) delete process.env.ORRERY_PREBUILT_FIXTURES;
    else process.env.ORRERY_PREBUILT_FIXTURES = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fixture identity includes compiler, catalogue provisioning and profile changes and is portable between checkouts', async () => {
  const root = fs.mkdtempSync(path.resolve('.context/test-fixtures-probe-'));
  const fingerprint = async cwd => (await execute(process.execPath, ['-e',
    `process.stdout.write(require(${JSON.stringify(require.resolve('./fixture-builds.cjs'))}).sourceFingerprint())`], { cwd })).stdout;
  try {
    for (const name of ['first', 'second']) {
      const checkout = path.join(root, name);
      for (const directory of ['src', 'tests', 'scripts', 'catalog-profiles']) fs.mkdirSync(path.join(checkout, directory), { recursive: true });
      fs.cpSync(path.join(__dirname, 'fixtures/three-reference'), path.join(checkout, 'tests/fixtures/three-reference'), { recursive: true });
      fs.writeFileSync(path.join(checkout, 'postcss.config.js'), 'module.exports = { plugins: [] };');
      fs.writeFileSync(path.join(checkout, 'scripts/catalog.cjs'), 'module.exports = {};');
      fs.writeFileSync(path.join(checkout, 'catalog-profiles/ties-indexed.json'), '{"mode":"indexed"}');
    }
    const first = path.join(root, 'first'), second = path.join(root, 'second');
    const original = await fingerprint(first);
    assert.equal(await fingerprint(second), original, 'Checkout location does not change fixture identity');
    for (const file of ['Orbit.js', 'constants.js', 'shader.js', 'manifest.json']) {
      const filename = path.join(first, 'tests/fixtures/three-reference', file);
      const bytes = fs.readFileSync(filename);
      fs.appendFileSync(filename, '\n');
      assert.notEqual(await fingerprint(first), original, `Three reference ${file} invalidates prepared fixtures`);
      fs.writeFileSync(filename, bytes);
      assert.equal(await fingerprint(first), original);
    }
    fs.writeFileSync(path.join(first, 'postcss.config.js'), 'module.exports = { plugins: ["changed"] };');
    assert.notEqual(await fingerprint(first), original, 'CSS compiler configuration invalidates prepared fixtures');
    const withCompilerChange = await fingerprint(first);
    fs.appendFileSync(path.join(first, 'scripts/catalog.cjs'), '// changed');
    assert.notEqual(await fingerprint(first), withCompilerChange, 'Catalogue provisioning changes invalidate prepared fixtures');
    const withProvisioningChange = await fingerprint(first);
    fs.writeFileSync(path.join(first, 'catalog-profiles/ties-indexed.json'), '{"mode":"whole"}');
    assert.notEqual(await fingerprint(first), withProvisioningChange, 'Catalogue profile changes invalidate prepared fixtures');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

async function discover(...args) {
  const env = { ...process.env };
  delete env.BROWSERS;
  delete env.ORRERY_TEST_GROUPS;
  delete env.ORRERY_TEST_MODE;
  delete env.ORRERY_PREVIOUS_COVERAGE;
  const { stdout } = await execute(process.execPath, [cli, 'test', '--list', '--reporter=json', ...args], { env, maxBuffer: 4 * 1024 * 1024 });
  const rows = [];
  function visit(suite, parents = []) {
    for (const spec of suite.specs || []) {
      for (const item of spec.tests) rows.push({ id: spec.id, project: item.projectName, title: [...parents, spec.title].join(' / ') });
    }
    for (const child of suite.suites || []) visit(child, [...parents, child.title]);
  }
  visit(JSON.parse(stdout));
  return rows;
}

test('split comet cases together run every former controls suite exactly once', () => {
  const { panelSuites } = require('./comets-browser.cjs');
  // The former single "controls" case ran these five suites, then the positions sequence.
  const former = ['options-feedback', 'comet-chooser', 'info-dialogs', 'options-help', 'asteroid-count'];
  assert.deepEqual(panelSuites('all'), former);
  const scheduled = ['options', 'chooser'].flatMap(part => panelSuites(part));
  assert.deepEqual([...scheduled].sort(), [...former].sort());
  assert.deepEqual(panelSuites('options'), ['options-feedback', 'options-help', 'asteroid-count']);
  for (const part of ['selection', 'lifecycle']) assert.deepEqual(panelSuites(part), []);
  for (const suite of former) assert.equal(typeof require(`./${suite}.cjs`), 'function', suite);
  // Exactly these parts are scheduled, per renderer, by the native spec, and
  // the positions sequence runs in exactly one of them.
  const spec = fs.readFileSync(path.join(__dirname, 'playwright/browser.spec.cjs'), 'utf8');
  assert.deepEqual([...spec.matchAll(/\['(\w+)', 'comet [^']+'\]/g)].map(match => match[1]), ['options', 'chooser']);
  const suite = fs.readFileSync(path.join(__dirname, 'comets-browser.cjs'), 'utf8');
  assert.match(suite, /positions = part === 'all' \|\| part === 'options';/);
});

test('native discovery preserves the complete case inventory of every project', async () => {
  const all = await discover();
  const required = ['historical fixture assets', 'preview entry', 'preview footer loading', 'atomic date seeks', 'first-visit introduction', 'main playback and date controls', 'promoted root', 'configured promotion', 'default indexed catalogue', 'development texture lifecycle', 'raw App lifecycle', 'comet selection persistence, races and history',
    ...['three', 'pixi'].flatMap(renderer => [`comet options feedback, populations and scientific positions (${renderer})`,
      `comet chooser and information dialogs (${renderer})`,
      `comet acquisition, replacement and public startup (${renderer})`]), 'named planets and dwarfs',
    ...['unified'].flatMap(app => ['GPU numerics', 'rendering, readouts', 'options controls',
      'pixel ratio and display transitions', 'texture recovery', 'benchmark frames'].map(title => `${app} / ${title}`))];
  const catalogue = ['catalogue loading, demand, transport', 'catalogue replacement, recovery', 'catalogue frame commits'];
  const catalogueChromium = ['catalogue benchmark completion', 'catalogue configured preview development'];
  for (const browser of ['chromium', 'firefox', 'webkit']) {
    const cases = all.filter(row => row.project === browser);
    assert.equal(cases.length, 60);
    for (const renderer of ['pixi', 'three']) {
      assert.equal(cases.filter(row => row.title.includes(`time scrubber previews, loading races and accessible controls (${renderer})`)).length, 1);
    }
    assert.equal(cases.filter(row => row.title.includes('Three ')).length, 5);
    assert.equal(cases.filter(row => row.title.includes('Renderer switching ')).length, 22);
    for (const title of [...required, ...catalogue]) assert.equal(cases.filter(row => row.title.includes(title)).length, 1, `${browser}: ${title}`);
    // ci-shards.test.cjs partitions this inventory as the workflow matrix does.
    const count = plan([], { full: true }).matrix.include.filter(job => job.project === browser).length;
    assert(count > 1, `${browser}: full mode must shard`);
  }
  const chromiumOnly = all.filter(row => row.project === 'chromium-only');
  assert.equal(chromiumOnly.length, 13);
  for (const title of catalogueChromium) assert.equal(chromiumOnly.filter(row => row.title.includes(title)).length, 1, title);
  const standalone = await discover('--config=playwright.standalone.config.cjs');
  assert.equal(standalone.length, 2, 'Standalone never inherits the full project matrix');
  assert(standalone.every(row => row.project === 'standalone' && row.title.includes('public startup')));
});
