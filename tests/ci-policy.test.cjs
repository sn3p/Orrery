const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { plan, selection, fixtureKeys, mode } = require('./ci-policy.cjs');
const { fromEvent, changedFiles } = require('../scripts/ci-plan.cjs');
const { verify } = require('../scripts/ci-gate.cjs');

test('workflow protects readiness coverage while superseding routine PR updates', () => {
  const workflow = require('js-yaml').load(fs.readFileSync('.github/workflows/pages.yml', 'utf8'));
  assert.deepEqual([...workflow.on.pull_request.types].sort(),
    ['opened', 'synchronize', 'reopened', 'ready_for_review'].sort());
  // These expressions use the JS-compatible subset of Actions syntax: property
  // access, equality and boolean operators with lowercase string constants.
  // Evaluate the parsed scalar values, independently of YAML formatting.
  const evaluate = (expression, github) => Function('github', `return (${expression});`)(github);
  const render = (value, github) => value.replace(/\$\{\{([\s\S]*?)\}\}/g,
    (_, expression) => String(evaluate(expression, github)));
  const context = (action, draft = false, number = 123) => ({ event_name: 'pull_request',
    ref: `refs/pull/${number}/merge`, event: { action, pull_request: { draft, number } } });
  const group = github => render(workflow.concurrency.group, github);
  const update = context('synchronize');
  const ready = context('ready_for_review');
  assert.notEqual(group(ready), group(update), 'Routine pushes must not cancel readiness coverage');
  assert.equal(group(ready), group(context('opened')), 'Opening ready and marking ready share the full-run group');
  for (const event of [update, context('reopened'), context('opened', true), context('synchronize', true)]) {
    assert.equal(group(event), group(update), 'Draft/routine updates supersede one another');
    assert.equal(render(workflow.concurrency['cancel-in-progress'], event), 'true');
    assert.equal(render(workflow.concurrency.queue, event), 'single');
  }
  assert.equal(render(workflow.concurrency['cancel-in-progress'], ready), 'true');
  for (const action of ['synchronize', 'ready_for_review']) {
    assert.notEqual(group(context(action, false, 123)), group(context(action, false, 456)), 'PR groups are isolated');
  }
  const master = { event_name: 'push', ref: 'refs/heads/master', event: {} };
  assert.notEqual(group(master), group(update));
  assert.notEqual(group(master), group(ready));
  assert.equal(render(workflow.concurrency['cancel-in-progress'], master), 'false');
  assert.equal(render(workflow.concurrency.queue, master), 'max');
});

test('all browser-installing jobs use the pinned Ubuntu release', () => {
  const yaml = require('js-yaml');
  let checked = 0;
  for (const filename of fs.readdirSync('.github/workflows').filter(name => /\.ya?ml$/.test(name))) {
    const workflow = yaml.load(fs.readFileSync(path.join('.github/workflows', filename), 'utf8'));
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const installsBrowser = job.steps?.some(step => step.uses === './.github/actions/browser-setup'
        || /playwright\s+install/.test(step.run || ''));
      if (!installsBrowser) continue;
      assert.equal(job['runs-on'], 'ubuntu-24.04', `${filename}:${name} must not drift with ubuntu-latest`);
      checked++;
    }
  }
  assert(checked >= 3, 'Pages shards, standalone and exact-data browser consumers are covered');
});

test('path policy preserves risky changes, unions groups and defaults unknown files to full', () => {
  assert.equal(plan(['docs/browser-tests.md', 'README.md']).code, false);
  assert.equal(plan(['src/css/main.css']).groups, 'core,ui');
  assert.equal(plan(['src/js/Gui.js']).groups, 'core,ui,graphics,data');
  assert.equal(plan(['src/unified/ui/Options.js']).groups, 'core,ui');
  assert.equal(plan(['src/unified/compat/pr73-assets/main.js.gz']).groups, 'core,ui,build,dev');
  for (const file of ['src/unified/index.js', 'src/unified/index.html', 'src/unified/renderers.js']) {
    assert.equal(plan([file]).groups, 'core,ui,build,dev', file);
    for (const suffix of ['.map', '.old', '.gz', '/nested.js', '.copy.js']) {
      const unknown = file + suffix;
      assert.equal(plan([unknown]).groups, 'full', unknown);
      assert(plan([unknown]).buildTests, unknown);
    }
  }
  assert(plan(['src/unified/index.html']).buildTests);
  for (const file of ['src/unified/favicon.svg', 'src/unified/favicon-32.png']) {
    assert.equal(plan([file]).groups, 'core,ui,build,dev', file); assert(plan([file]).buildTests, file);
  }
  assert.equal(plan(['src/unified/App.js']).groups, 'core,ui,graphics,data');
  const data = plan(['src/unified/catalog/CatalogLoader.js']);
  assert.equal(data.groups, 'core,data,build'); assert(data.buildTests);
  assert.equal(plan(['src/css/main.css', 'catalog-profiles/latest.json']).groups, 'core,ui,data,build');
  for (const file of ['package-lock.json', '.github/workflows/pages.yml', 'tests/gpu.cjs',
    'src/js/index.js', 'tests/new.spec.cjs', 'scripts/build.cjs', 'webpack.config.js', 'src/new-runtime.js', 'migration/orrery3d/src/App.js',
    'src/unified/index.mjs', 'src/unified/index.css', 'src/unified/renderers.json', 'src/js/index']) {
    assert.equal(plan([file]).groups, 'full', file);
    assert(plan([file]).buildTests, file);
  }
  for (const value of ['oops', 'ui', 'core,typo', 'full,core', '']) assert.throws(() => selection(value));
  for (const value of ['oops', '', 'core']) assert.throws(() => mode(value));
  assert.equal(fixtureKeys(['full']), null);
  assert(!fixtureKeys(['core']).has('unified/gpu'));
  const known = new Set([...require('./fixture-builds.cjs').definitions.map(item => item.key), 'lazy-preview', 'catalog', 'three']);
  for (const groups of [['core'], ['core', 'ui']]) {
    for (const key of fixtureKeys(groups)) assert(known.has(key), `Unknown selected fixture: ${key}`);
  }
  assert(fixtureKeys(['core', 'ui']).has('unified/production'));
  const routineFixtures = fixtureKeys(['full'], 'pr');
  assert(routineFixtures.has('unified/initialization'));
  assert(!routineFixtures.has('unified/gpu'));
  assert(!routineFixtures.has('unified/benchmark'));
  for (const files of [['src/css/main.css'], ['src/unified/App.js'], ['tests/runtime-diagnostics.cjs'], ['package-lock.json']]) {
    const result = plan(files);
    assert.equal(result.mode, 'pr');
    assert.equal(result.matrix.include.length, 6, files.join(','));
  }
  assert.equal(plan([], { full: true }).mode, 'full');
  assert.equal(plan([], { full: true }).matrix.include.length, 13);
  for (const files of [['src/css/main.css'], ['src/unified/App.js'], ['package-lock.json']]) {
    const draft = plan(files, { draft: true });
    assert.equal(draft.budget, 'draft'); assert.equal(draft.mode, 'pr'); assert.equal(draft.groups, 'core');
    assert(draft.code);
    assert.deepEqual(draft.matrix.include.map(job => job.id), ['chromium-1', 'chromium-2', 'chromium-3', 'chromium-only']);
  }
  assert.equal(plan(['docs/browser-tests.md'], { draft: true }).code, false);
  assert.throws(() => plan([], { full: true, draft: true }));
});

test('reduced prepared manifest reaches the real public-assets browser boundary', async t => {
  const { inventory, sourceFingerprint } = require('./fixture-builds.cjs');
  const root = fs.mkdtempSync(path.resolve('.context/core-fixture-probe-'));
  const previous = process.env.ORRERY_PREBUILT_FIXTURES;
  process.env.ORRERY_PREBUILT_FIXTURES = root;
  t.after(() => {
    if (previous === undefined) delete process.env.ORRERY_PREBUILT_FIXTURES;
    else process.env.ORRERY_PREBUILT_FIXTURES = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const manifest = { version: 1, source: sourceFingerprint(), fixtures: {} };
  // The consumer checks exact catalogue/fonts and actual prepared-build routing
  // before opening a browser. Missing policy keys must fail at this boundary.
  const catalog = require('./historical-catalog.cjs').readCatalog();
  for (const key of fixtureKeys(['core'])) {
    const directory = path.join(root, key);
    fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'data/catalog.json'), catalog);
    fs.copyFileSync('src/unified/comets/vectors.json', path.join(directory, 'data/vectors.json'));
    fs.cpSync('src/fonts', path.join(directory, 'fonts'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'bundle.js'), '// prepared test fixture');
    manifest.fixtures[key] = inventory(directory);
  }
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  const reachedBrowser = new Error('reached browser boundary');
  await assert.rejects(require('./assets.cjs').run({
    browser: { newPage: async () => { throw reachedBrowser; } }, name: 'chromium', output: path.join(root, 'consumer'),
  }), error => error === reachedBrowser);
});

test('planner CLI handles real PR divergence, rename/delete, push, missing history, schedule and manual events', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-ci-plan-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'fixture@example.invalid');
  fs.mkdirSync(path.join(directory, 'src/css'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'src/css/main.css'), 'body {}');
  git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'topic');
  fs.mkdirSync(path.join(directory, 'docs')); git('mv', 'src/css/main.css', 'docs/moved.md');
  git('commit', '-qm', 'rename'); const head = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'base-moved', base);
  fs.writeFileSync(path.join(directory, 'package-lock.json'), '{}');
  git('add', '.'); git('commit', '-qm', 'unrelated base work'); const movedBase = git('rev-parse', 'HEAD').trim();
  const cli = path.resolve('scripts/ci-plan.cjs');
  function run(name, event) {
    const eventPath = path.join(directory, 'event.json'), output = path.join(directory, 'output'), summary = path.join(directory, 'summary');
    fs.writeFileSync(eventPath, JSON.stringify(event)); fs.writeFileSync(output, ''); fs.writeFileSync(summary, '');
    execFileSync(process.execPath, [cli], { cwd: directory, env: { ...process.env,
      GITHUB_SHA: git('rev-parse', 'HEAD').trim(),
      GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }, stdio: 'pipe' });
    return Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map(line => {
      const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)];
    }));
  }
  assert.deepEqual(changedFiles('pull_request', { pull_request: { base: { sha: movedBase }, head: { sha: head } } }, git),
    ['docs/moved.md', 'src/css/main.css'], 'Rename keeps removed code; unrelated base work stays outside the PR diff');
  const pr = run('pull_request', { action: 'synchronize', pull_request: { base: { sha: movedBase }, head: { sha: head } } });
  assert.equal(pr.groups, 'core,ui', 'Routine PRs retain actual path selection across a divergent base and rename');
  assert.equal(pr.code, 'true'); assert.equal(pr.mode, 'pr');
  assert.equal(JSON.parse(pr.matrix).include.length, 6);
  assert.equal(run('push', { before: base, after: head }).groups, 'core,ui');
  assert.equal(run('push', { before: '0'.repeat(40), after: head }).groups, 'full');
  assert.equal(run('push', { before: 'a'.repeat(40), after: head }).groups, 'full');
  for (const name of ['schedule', 'workflow_dispatch', 'unknown']) {
    const result = run(name, {});
    assert.equal(result.groups, 'full'); assert.equal(result.mode, 'full');
  }
  assert.equal(run('push', { before: '0'.repeat(40), after: head }).mode, 'pr');
  assert.equal(fromEvent('push', { before: base, after: head }, () => '').code, false);

  // Real CLI + Git range: draft, full readiness and routine fixup events.
  const range = { base: { sha: movedBase }, head: { sha: head } };
  for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
    for (const draft of [true, false]) {
      const full = !draft && ['opened', 'ready_for_review'].includes(action);
      const result = run('pull_request', { action, pull_request: { ...range, draft } });
      assert.equal(result.budget, draft ? 'draft' : full ? 'full' : 'routine');
      assert.equal(result.mode, full ? 'full' : 'pr');
      assert.equal(result.groups, draft ? 'core' : full ? 'full' : 'core,ui');
      assert.equal(result['build-tests'], String(full));
      assert.equal(JSON.parse(result.matrix).include.length, draft ? 4 : full ? 13 : 6);
    }
  }
  // An actual documentation-only commit reaches the CLI output boundary for
  // both readiness events and later PR updates, rather than stubbing git.
  git('checkout', '-qb', 'docs-only', base);
  fs.mkdirSync(path.join(directory, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'docs/notes.md'), 'Documentation only');
  git('add', 'docs/notes.md'); git('commit', '-qm', 'docs only');
  const docsRange = { base: { sha: movedBase }, head: { sha: git('rev-parse', 'HEAD').trim() } };
  for (const action of ['opened', 'ready_for_review', 'synchronize', 'reopened']) {
    for (const draft of [true, false]) {
      const result = run('pull_request', { action, pull_request: { ...docsRange, draft } });
      assert.equal(result.code, 'false'); assert.equal(result['build-tests'], 'false');
    }
  }
  // Missing history selects all routine groups and build integrations; drafts
  // retain their browser budget and readiness still selects exhaustive mode.
  for (const action of ['synchronize', 'ready_for_review']) {
    for (const draft of [true, false]) {
      const unknown = run('pull_request', { action, pull_request: { draft } });
      assert.equal(unknown.mode, !draft && action === 'ready_for_review' ? 'full' : 'pr');
      assert.equal(unknown.groups, draft ? 'core' : 'full');
      assert.equal(unknown['build-tests'], 'true');
    }
  }

  // Exercise the workflow's real Git diff and output boundary, not only the
  // pure classifier: entry-like additions and their deletions must run full.
  git('checkout', '-q', 'topic');
  for (const file of ['src/js/index.js.map', 'src/unified/renderers.js.old', 'src/unified/index.html.gz']) {
    const before = git('rev-parse', 'HEAD').trim();
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), 'unknown entry-like file');
    git('add', file); git('commit', '-qm', 'add unknown entry-like file');
    const after = git('rev-parse', 'HEAD').trim();
    for (const result of [run('push', { before, after }),
      run('pull_request', { pull_request: { base: { sha: before }, head: { sha: after } } })]) {
      assert.equal(result.groups, 'full', file);
      assert.equal(result['build-tests'], 'true', file);
      assert.equal(result.code, 'true', file);
    }
    git('rm', '-q', file); git('commit', '-qm', 'remove unknown entry-like file');
    assert.equal(run('push', { before: after, after: git('rev-parse', 'HEAD').trim() }).groups, 'full', file);
  }
});

test('native selection retains core in Chromium, smoke in other engines and two independent standalone cases', async t => {
  const cli = require.resolve('@playwright/test/cli');
  const list = (groups, runMode, args) => [process.execPath, [cli, 'test', '--list', '--reporter=json', ...args], {
    encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, BROWSERS: 'chromium,firefox,webkit', ORRERY_TEST_GROUPS: groups, ORRERY_TEST_MODE: runMode, ORRERY_PREVIOUS_COVERAGE: '' },
  }];
  const parse = stdout => {
    const rows = [];
    function visit(suite) {
      for (const spec of suite.specs || []) for (const item of spec.tests) rows.push({ title: spec.title, project: item.projectName, tags: spec.tags });
      for (const child of suite.suites || []) visit(child);
    }
    visit(JSON.parse(stdout)); return rows;
  };
  const discover = (groups, runMode = 'full', ...args) => parse(execFileSync(...list(groups, runMode, args)));
  // Each workflow job's share of the duration-based assignment, exactly as the
  // job obtains it: scripts/ci-shard.cjs writes the list and the real CLI must
  // resolve it to the assigned cases. One unfiltered listing per project.
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-policy-shards-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const discoverJobs = (groups, runMode, jobs) => {
    const { discover: discoverCases } = require('./ci-shards.cjs');
    const { select } = require('../scripts/ci-shard.cjs');
    const env = list(groups, runMode, [])[2].env, inventory = new Map();
    const find = (project, { args = [] } = {}) => {
      if (args.length) return discoverCases(project, { args, env });
      if (!inventory.has(project)) inventory.set(project, discoverCases(project, { env }));
      return inventory.get(project);
    };
    return jobs.map(job => select(job.project, job.shard, { output: path.join(output, `${job.id}.txt`), find }).mine.cases
      .map(row => ({ title: row.titlePath.at(-1), project: job.project })));
  };
  const core = discover('core');
  assert.equal(core.length, 55);
  assert(core.some(row => row.title.startsWith('time scrubber')));
  assert(core.some(row => row.project === 'chromium' && row.title.startsWith('comet selection')));
  for (const browser of ['firefox', 'webkit']) {
    const cases = core.filter(row => row.project === browser);
    assert.equal(cases.length, 2); assert(cases.every(row => row.tags.includes('smoke')));
  }
  assert(core.some(row => row.title.startsWith('representative production')));
  assert(!core.some(row => /benchmark|raw App lifecycle|GPU numerics, uploads/.test(row.title)));
  assert(!core.some(row => row.title.startsWith('Three scenes')), 'Full Three graphics remains outside the core budget');
  const ui = discover('core,ui');
  for (const browser of ['chromium', 'firefox', 'webkit']) {
    assert(ui.some(row => row.project === browser && row.title === 'pixel ratio and display transitions'));
    assert(ui.some(row => row.project === browser && row.title.startsWith('preview footer')));
  }
  const full = discover('full'); assert.equal(full.length, 199);
  assert(full.some(row => row.title.includes('configured promotion')));
  assert(full.some(row => row.title.includes('benchmark CLI provenance')));
  // Follow actual workflow outputs through native discovery and its shards.
  // Routine follow-up pushes select all groups for test changes, but only
  // readiness/nightly/manual events request exhaustive execution mode.
  const routine = plan(['tests/runtime-diagnostics.cjs']);
  const expected = discover(routine.groups, routine.mode);
  assert(expected.length < full.length / 2);
  assert(expected.some(row => row.title.includes('speed-eight buffering')));
  assert(!expected.some(row => row.tags.includes('extended')));
  assert(!expected.some(row => /benchmark|raw App lifecycle|GPU numerics, uploads|Three scenes/.test(row.title)));
  for (const browser of ['firefox', 'webkit']) {
    const cases = expected.filter(row => row.project === browser);
    assert.equal(cases.length, 2); assert(cases.every(row => row.tags.includes('smoke')));
  }
  const identity = row => `${row.project}: ${row.title}`;
  const [routineJobs, smallestJobs] = await Promise.all([
    discoverJobs(routine.groups, routine.mode, routine.matrix.include),
    discoverJobs('core', 'pr', routine.matrix.include),
  ]);
  const sharded = routineJobs.flat();
  assert.deepEqual(sharded.map(identity).sort(), expected.map(identity).sort());
  assert.equal(new Set(sharded.map(identity)).size, expected.length);
  // Even the smallest selection gives every routine browser job work. Full-mode
  // shards are checked the same way in ci-shards.test.cjs.
  routine.matrix.include.forEach((job, i) => assert(smallestJobs[i].length > 0, job.name));
  // Draft jobs must remain an exact subset of the routine jobs. Reuse the
  // existing native core listings instead of spawning more discovery processes.
  const draft = plan(['tests/runtime-diagnostics.cjs'], { draft: true });
  const draftJobs = draft.matrix.include.map(job => {
    const index = routine.matrix.include.findIndex(other => other.id === job.id);
    assert(index >= 0, `Draft job is absent from routine matrix: ${job.id}`);
    assert.deepEqual(job, routine.matrix.include[index]);
    return smallestJobs[index];
  });
  assert(draftJobs.every(rows => rows.length > 0));
  assert.deepEqual(draftJobs.flat().map(identity).sort(),
    core.filter(row => row.project.startsWith('chromium')).map(identity).sort());
  const data = discover(plan(['src/unified/catalog/CatalogLoader.js']).groups, 'pr');
  assert(data.some(row => row.title.includes('catalogue frame commits')));
  assert(!data.some(row => /benchmark|development|HMR/.test(row.title) && !row.title.includes('speed-eight')));
  const css = discover(plan(['src/css/main.css']).groups, 'pr');
  assert(css.some(row => row.project === 'chromium' && row.title === 'options controls, keyboard and responsive layout'));
  for (const groups of ['core', 'full']) {
    const standalone = discover(groups, 'pr', '--config=playwright.standalone.config.cjs');
    assert.equal(standalone.length, 2); assert(standalone.every(row => row.project === 'standalone'));
  }
});

test('aggregate gate rejects failing, cancelled, missing or unexpectedly skipped selected jobs', () => {
  const baseline = { plan: { result: 'success', outputs: { code: 'true', 'build-required': 'false', 'build-reused': 'false' } },
    node: { result: 'success' }, build: { result: 'success' }, 'build-tests': { result: 'skipped' },
    'browser-tests': { result: 'success' }, standalone: { result: 'success' } };
  const requirements = { node: true, build: true, 'build-tests': false, 'browser-tests': true, standalone: true };
  baseline.plan.outputs.execution = JSON.stringify(requirements);
  verify(baseline);
  const malformed = structuredClone(baseline); delete malformed.plan.outputs.code;
  assert.throws(() => verify(malformed));
  for (const job of ['plan', 'node', 'build', 'browser-tests', 'standalone']) {
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      const value = structuredClone(baseline); value[job].result = result;
      assert.throws(() => verify(value), undefined, `${job} ${result}`);
    }
  }
  const full = structuredClone(baseline); full.plan.outputs['build-required'] = 'true';
  full.plan.outputs.execution = JSON.stringify({ ...requirements, 'build-tests': true });
  assert.throws(() => verify(full)); full['build-tests'].result = 'success'; verify(full);
  const docs = structuredClone(baseline); docs.plan.outputs.code = 'false';
  docs.plan.outputs.execution = JSON.stringify(Object.fromEntries(Object.keys(requirements).map(job => [job, false])));
  for (const job of ['node', 'build', 'browser-tests', 'standalone']) docs[job].result = 'skipped';
  verify(docs);
});
