const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { plan } = require('./ci-policy.cjs');
const { assign, discover, estimate, key, loadTimings, parseShard, rebalanceCommand, testList, timingsFile, unmeasuredNotice, validate } = require('./ci-shards.cjs');
const { select, summary } = require('../scripts/ci-shard.cjs');
const { combine, compare, imbalance, markdown, ownReports, readBlob, record } = require('../scripts/ci-timings.cjs');

const sha = 'a'.repeat(40);
const source = { run: 7, sha, environment: 'Playwright/1.63.0 (x64; ubuntu 24.04)' };
const timings = engines => ({ version: 1, sources: [source], engines, problem: null });
const row = (title, file = 'a.spec.cjs') => ({ id: `${file}:${title}`, file, titlePath: title.split(' / ') });
const name = title => key(row(title));
const loads = assignment => assignment.shards.map(shard => shard.seconds);
const ids = shards => shards.flatMap(shard => shard.cases.map(item => item.id)).sort();

// The selection environment of a workflow job, independent of the caller's.
function environment(values = {}) {
  const env = { ...process.env };
  for (const variable of ['BROWSERS', 'ORRERY_TEST_GROUPS', 'ORRERY_TEST_MODE', 'ORRERY_PREVIOUS_COVERAGE']) delete env[variable];
  return { ...env, ...values };
}
// Share the unfiltered inventory between the shards of one project.
function finder(env) {
  const inventory = new Map();
  return (project, { args = [] } = {}) => {
    if (args.length) return discover(project, { args, env });
    if (!inventory.has(project)) inventory.set(project, discover(project, { env }));
    return inventory.get(project);
  };
}

test('assignment balances recorded durations where equal case counts cannot', () => {
  // The shape of the suite: a few long cases first in file order, many short ones after.
  const seconds = [118, 97, 94, 60, 45, 30, ...Array(24).fill(3)];
  const cases = seconds.map((_, index) => row(`case ${String(index).padStart(2, '0')}`));
  const recorded = timings({ webkit: Object.fromEntries(cases.map((item, index) => [key(item), seconds[index]])) });
  const total = seconds.reduce((sum, value) => sum + value, 0);
  const byCount = [0, 1, 2].map(shard => seconds.slice(shard * 10, shard * 10 + 10).reduce((sum, value) => sum + value, 0));
  assert(Math.max(...byCount) / (total / 3) > 2, 'Equal counts leave one shard with over twice its share');
  const assignment = assign(cases, 'webkit', 3, recorded);
  assert(Math.max(...loads(assignment)) / (total / 3) < 1.05);
  assert.deepEqual(ids(assignment.shards), cases.map(item => item.id).sort(), 'Every case is assigned exactly once');
  assert.deepEqual(assignment.unmeasured, []);
  // Each job computes the partition on its own; discovery order must not matter.
  assert.deepEqual(assign([...cases].reverse(), 'webkit', 3, recorded).shards.map(shard => shard.cases.map(item => item.id)),
    assignment.shards.map(shard => shard.cases.map(item => item.id)));
});

test('new, renamed and deleted cases stay covered with conservative estimates', () => {
  const recorded = timings({
    chromium: { [name('kept')]: 10, [name('renamed before')]: 80, [name('deleted')]: 500, [name('other')]: 20, [name('only elsewhere')]: 4 },
    firefox: { [name('only elsewhere')]: 33, [name('kept')]: 12 },
  });
  // A case measured only in another engine takes that engine's duration.
  assert.deepEqual(estimate(name('only elsewhere'), 'webkit', recorded), { seconds: 33, measured: false });
  // Otherwise the high end of what this engine has recorded: a new case is
  // assumed expensive, so its shard is lighter than predicted, never heavier.
  assert.deepEqual(estimate(name('brand new'), 'chromium', recorded), { seconds: 500, measured: false });
  assert.deepEqual(estimate(name('brand new'), 'webkit', timings({})), { seconds: 60, measured: false });
  const cases = ['kept', 'renamed after', 'other', 'brand new'].map(title => row(title));
  const assignment = assign(cases, 'chromium', 2, recorded);
  assert.deepEqual(ids(assignment.shards), cases.map(item => item.id).sort());
  assert.deepEqual(assignment.unmeasured, [name('brand new'), name('renamed after')]);
  // The stale "deleted" duration informs estimates only; it is never scheduled.
  assert(!assignment.shards.some(shard => shard.cases.some(item => item.key === name('deleted'))));
  // More shards than cases leaves shards empty rather than dropping or repeating a case.
  const sparse = assign(cases.slice(0, 2), 'chromium', 4, recorded);
  assert.deepEqual(sparse.shards.map(shard => shard.cases.length), [1, 1, 0, 0]);
  assert.throws(() => assign([row('same'), row('same')], 'chromium', 2, recorded), /Ambiguous test identity/);
  assert.throws(() => assign(cases, 'chromium', 0, recorded), /Invalid shard count/);
});

test('missing, corrupt and invalid timing files never remove a case', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-shard-timings-'));
  try {
    const file = path.join(directory, 'timings.json');
    const cases = Array.from({ length: 7 }, (_, index) => row(`case ${index}`));
    const write = value => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    const invalid = [
      [null, /ENOENT/],
      ['{"version":1,', /JSON/],
      [{ version: 2, sources: [source], engines: {} }, /unsupported version/],
      [{ version: 1, sources: [], engines: {} }, /missing sources/],
      [{ version: 1, sources: [{ run: 7, sha: 'abc', environment: 'x' }], engines: {} }, /incomplete source provenance/],
      [{ version: 1, sources: [source], engines: [] }, /missing engines/],
      [{ version: 1, sources: [source], engines: { chromium: { [name('case 0')]: 0 } } }, /no positive duration/],
      [{ version: 1, sources: [source], engines: { chromium: { [name('case 0')]: '12' } } }, /no positive duration/],
    ];
    for (const [value, problem] of invalid) {
      if (value === null) fs.rmSync(file, { force: true }); else write(value);
      const loaded = loadTimings(file);
      assert.match(loaded.problem, problem);
      const assignment = assign(cases, 'chromium', 3, loaded);
      assert.deepEqual(ids(assignment.shards), cases.map(item => item.id).sort());
      assert.deepEqual(assignment.shards.map(shard => shard.cases.length), [3, 2, 2]);
      assert.equal(assignment.unmeasured.length, cases.length);
      assert.match(assignment.problem, problem);
      assert.match(summary({ project: 'chromium', shard: '1/3', cases: cases.length, assignment, mine: assignment.shards[0] }),
        /Recorded durations unavailable/);
    }
    write({ version: 1, sources: [source], engines: { chromium: { [name('case 0')]: 12 } } });
    assert.equal(loadTimings(file).problem, null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  for (const shard of ['0/3', '4/3', '1', '1/0', 'a/b', undefined]) assert.throws(() => parseShard(shard), /Invalid shard/);
  assert.deepEqual(parseShard('2/5'), { current: 2, total: 5 });
});

test('a list Playwright resolves differently fails the job instead of dropping the case', () => {
  const cases = [row('one'), row('two'), row('three')];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-shard-list-'));
  const output = path.join(directory, 'nested', 'list.txt');
  try {
    const recorded = timings({ chromium: { [name('one')]: 30, [name('two')]: 20, [name('three')]: 10 } });
    const exact = (project, { args = [] } = {}) => (args.length
      ? cases.filter(item => fs.readFileSync(output, 'utf8').includes(`${key(item)}\n`)) : cases);
    const selected = select('chromium', '1/2', { output, timings: recorded, find: exact });
    assert.deepEqual(selected.mine.cases.map(item => item.id), [row('one').id]);
    assert.equal(fs.readFileSync(output, 'utf8'), '[chromium] › a.spec.cjs › one\n');
    assert.match(summary(selected), /chromium shard 1\/2: 1 of 3 cases, predicted 30 s/);
    assert.match(summary(selected), /Predicted seconds per shard: 30 \/ 30\./);
    // Playwright matching nothing, or one case too many, is a hard failure.
    for (const resolved of [[], [row('one'), row('two')], [row('two')]]) {
      assert.throws(() => select('chromium', '1/2', { output, timings: recorded,
        find: (project, { args = [] } = {}) => (args.length ? resolved : cases) }), /Playwright resolved/);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  assert.throws(() => testList('chromium', [row('a › b')]), /cannot be written to a test list/);
  assert.throws(() => testList('chromium', [row(' padded')]), /cannot be written to a test list/);
});

test('committed timings are valid and every workflow shard resolves through Playwright to an exact partition', () => {
  const committed = validate(JSON.parse(fs.readFileSync(timingsFile, 'utf8')));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-shard-partition-'));
  try {
    const find = finder(environment());
    const full = plan([], { full: true }).matrix.include;
    for (const project of [...new Set(full.map(job => job.project))]) {
      const jobs = full.filter(job => job.project === project);
      const all = find(project);
      // select() asks the real CLI to resolve each written list and throws on any difference.
      const shards = jobs.map(job => select(project, job.shard, { output: path.join(directory, `${job.id}.txt`), find }));
      assert.deepEqual(ids(shards.map(shard => shard.mine)), all.map(item => item.id).sort(), `${project}: exact partition`);
      assert(shards.every(shard => shard.mine.cases.length > 0), `${project}: no empty shard`);
      // Deterministic for committed data, unlike a single noisy hosted run: if
      // this fails, one case has outgrown its shard and needs splitting.
      const predicted = shards.map(shard => shard.mine.seconds);
      const mean = predicted.reduce((sum, value) => sum + value, 0) / predicted.length;
      assert(Math.max(...predicted) / mean <= imbalance, `${project}: predicted ${predicted.map(Math.round).join('/')} s`);
    }
    // A readiness run after a draft excludes the draft's coverage; the remainder
    // is partitioned among the same jobs, again resolved by the real CLI.
    // (Draft and routine plans go through select() in ci-policy.test.cjs.)
    const draft = plan(['package-lock.json'], { draft: true });
    const previous = { groups: draft.groups, mode: draft.mode, projects: [...new Set(draft.matrix.include.map(job => job.project))] };
    const reusing = finder(environment({ ORRERY_TEST_GROUPS: 'full', ORRERY_TEST_MODE: 'full', ORRERY_PREVIOUS_COVERAGE: JSON.stringify(previous) }));
    for (const project of previous.projects) {
      const jobs = full.filter(job => job.project === project);
      const remaining = reusing(project);
      assert(remaining.length > 0 && remaining.length < find(project).length, `${project}: reuse narrows the selection`);
      const shards = jobs.map(job => select(project, job.shard, { output: path.join(directory, `reuse-${job.id}.txt`), find: reusing }));
      assert.deepEqual(ids(shards.map(shard => shard.mine)), remaining.map(item => item.id).sort(), `${project}: exact partition after reuse`);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

// A blob report as Playwright writes it, reduced to the events that are read.
function events({ run = 7, revision = sha, project = 'chromium', environmentName = source.environment, results }) {
  return [
    { method: 'onBlobReportMetadata', params: { version: 2, userAgent: environmentName } },
    { method: 'onConfigure', params: { config: { metadata: { gitCommit: { hash: revision },
      ci: { buildHref: `https://github.com/sn3p/Orrery/actions/runs/${run}` } } } } },
    { method: 'onProject', params: { project: { name: project, suites: [{ title: 'a.spec.cjs', entries: [
      { title: 'group', entries: results.filter(result => result.group).map(result => ({ testId: result.title, title: result.title })) },
      ...results.filter(result => !result.group).map(result => ({ testId: result.title, title: result.title })),
    ] }] } } },
    ...results.map(result => ({ method: 'onTestEnd', params: { test: { testId: result.title },
      result: { duration: result.seconds * 1000, status: result.status || 'passed' } } })),
  ].map(line => JSON.stringify(line)).join('\n');
}
const blob = options => readBlob(`report-${options.project || 'chromium'}-${options.run || 7}.zip`, () => events(options));

test('recorded timings take the median passing duration with run provenance', () => {
  const blobs = [
    blob({ run: 7, results: [{ title: 'one', seconds: 10 }, { title: 'nested', group: true, seconds: 4 }, { title: 'flaky', seconds: 180, status: 'timedOut' }] }),
    blob({ run: 8, results: [{ title: 'one', seconds: 30 }, { title: 'flaky', seconds: 20 }] }),
    blob({ run: 9, results: [{ title: 'one', seconds: 14 }] }),
    blob({ run: 9, project: 'firefox', environmentName: 'Playwright/1.63.0 (x64; ubuntu 26.04)', results: [{ title: 'one', seconds: 0.01 }] }),
    blob({ run: 9, project: 'standalone', results: [{ title: 'one', seconds: 3 }] }),
  ];
  const data = validate(combine(blobs));
  assert.deepEqual(data.engines, {
    chromium: { 'a.spec.cjs › flaky': 20, 'a.spec.cjs › group › nested': 4, 'a.spec.cjs › one': 14 },
    firefox: { 'a.spec.cjs › one': 0.1 },
  });
  assert.deepEqual(data.sources.map(item => item.run), [7, 8, 9]);
  assert.equal(data.sources[2].environment, 'Playwright/1.63.0 (x64; ubuntu 24.04); Playwright/1.63.0 (x64; ubuntu 26.04)');
  assert.throws(() => combine([blob({ run: 7, results: [] }), blob({ run: 7, revision: 'b'.repeat(40), results: [] })]), /mixes revisions/);
  assert.throws(() => combine([blob({ run: 7, results: [{ title: 'one', seconds: 1 }] }), blob({ run: 7, results: [{ title: 'one', seconds: 1 }] })]), /more than once/);
  assert.throws(() => combine([{ ...blobs[0], run: null }]), /lacks its run and revision/);
  assert.throws(() => readBlob('x.zip', () => ''), /not a Playwright blob report/);
});

test('the rebalance command rewrites timings against the current inventory', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-rebalance-'));
  const output = path.join(directory, 'timings.json');
  const inventory = { chromium: [row('one'), row('added')], firefox: [row('one')], webkit: [], 'chromium-only': [] };
  const reports = {
    7: [{ project: 'chromium', results: [{ title: 'one', seconds: 10 }, { title: 'removed', seconds: 99 }] },
      { project: 'firefox', results: [{ title: 'one', seconds: 12 }] }],
    8: [{ project: 'chromium', results: [{ title: 'one', seconds: 20 }] }],
    9: [],
  };
  // Stand-in archives hold the report lines directly, as gh run download lays them out.
  const options = { output, find: project => inventory[project], read: file => readBlob(file, name => fs.readFileSync(name, 'utf8')),
    download: (run, target) => reports[run].forEach((report, index) => {
      fs.mkdirSync(path.join(target, `playwright-blob-${index}`), { recursive: true });
      fs.writeFileSync(path.join(target, `playwright-blob-${index}`, 'report.zip'), events({ run: report.run || Number(run), ...report }));
    }) };
  try {
    fs.writeFileSync(output, 'previous contents');
    for (const runs of [[], ['7; rm -rf'], ['07'], ['-1']]) assert.throws(() => record(runs, options), /Usage/);
    assert.throws(() => record(['9'], options), /no Playwright blob reports/);
    reports[9] = [{ run: 7, project: 'chromium', results: [] }];
    assert.throws(() => record(['9'], options), /belongs to another run/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'previous contents', 'A rejected refresh leaves the recorded timings untouched');
    fs.rmSync(output);
    const result = record(['7', '8'], options);
    assert.deepEqual(result.dropped, ['chromium: a.spec.cjs › removed']);
    assert.deepEqual(result.unmeasured, ['chromium: a.spec.cjs › added']);
    const written = loadTimings(output);
    assert.equal(written.problem, null);
    assert.deepEqual(written.engines, { chromium: { 'a.spec.cjs › one': 15 }, firefox: { 'a.spec.cjs › one': 12 } });
    assert.deepEqual(written.sources.map(item => item.run), [7, 8]);
    // A later run that measures fewer of the current cases (routine, draft or
    // failed) is refused, and the recorded timings stay as they were.
    const before = fs.readFileSync(output, 'utf8');
    assert.throws(() => record(['8'], options), /firefox: these runs have no passing result for 1 case\(s\) with a recorded duration \(a\.spec\.cjs › one\)\. Use successful full runs/);
    // The same number of measured cases is not enough: here "added" gains a
    // duration while the failed "one" would lose the one it has.
    reports[7][0].results[0].status = 'failed';
    reports[7][0].results.push({ title: 'added', seconds: 5 });
    assert.throws(() => record(['7'], options), /chromium: these runs have no passing result for 1 case\(s\) with a recorded duration \(a\.spec\.cjs › one\)/);
    assert.equal(fs.readFileSync(output, 'utf8'), before);
    // With every recorded case passing again, the added case gains its duration.
    reports[7][0].results[0].status = 'passed';
    assert.deepEqual(record(['7'], options).unmeasured, []);
    assert.deepEqual(loadTimings(output).engines.chromium, { 'a.spec.cjs › added': 5, 'a.spec.cjs › one': 10 });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('the balance report compares prediction with this run and only marks an uneven or incomplete result', () => {
  const cases = ['one', 'two', 'three', 'four'].map(title => row(title));
  const recorded = timings({ chromium: { [name('one')]: 40, [name('two')]: 30, [name('three')]: 20 } });
  const matrix = { include: [{ project: 'chromium', shard: '1/2' }, { project: 'chromium', shard: '2/2' }, { project: 'firefox', shard: '1/1' }] };
  const find = project => (project === 'chromium' ? cases : [row('one')]);
  const report = compare(matrix, [
    blob({ results: [{ title: 'one', seconds: 100 }, { title: 'two', seconds: 31 }, { title: 'three', seconds: 19 }] }),
    blob({ project: 'firefox', results: [{ title: 'one', seconds: 9 }] }),
    blob({ project: 'standalone', results: [{ title: 'one', seconds: 3 }] }),
  ], { timings: recorded, find });
  const [chromium, firefox] = report.engines;
  // "four" is unmeasured (estimated 40 s) and has no result in this run.
  assert.deepEqual(chromium.shards, [
    { shard: '1/2', cases: 2, predicted: 70, observed: 31 },
    { shard: '2/2', cases: 2, predicted: 60, observed: 119 },
  ]);
  assert.equal(chromium.slowestOverMean, 1.59);
  assert.deepEqual(chromium.unmeasured, [name('four')]);
  assert.deepEqual(chromium.missing, [name('four')]);
  assert.deepEqual(chromium.repeated, []);
  assert.equal(firefox.slowestOverMean, null, 'A single job has no balance to report');
  assert.deepEqual(report.durations.chromium, { [name('one')]: 100, [name('three')]: 19, [name('two')]: 31 });
  assert.deepEqual(Object.keys(report.durations), ['chromium', 'firefox'], 'Only projects of the shard matrix; not the standalone report');
  assert.equal(report.run, 7);
  assert.equal(report.sha, sha);
  const text = markdown(report);
  assert.match(text, /\| chromium \| 70 \/ 60 \| 31 \/ 119 \| 1\.59 \| above 1\.25; 1 unmeasured; 1 not executed \|/);
  assert.match(text, /\| firefox \| 40 \| 9 \| n\/a \| 1 unmeasured \|/);
  // The per-shard summary and the run report word unmeasured cases identically.
  const notice = unmeasuredNotice(['x'])[1];
  assert.match(notice, new RegExp(rebalanceCommand.replace(/[.<>]/g, '\\$&')));
  assert(text.includes(unmeasuredNotice(['chromium › ' + name('four'), 'firefox › ' + name('one')]).join('\n')));
  const unmeasuredShard = assign(cases, 'chromium', 2, recorded);
  assert(summary({ project: 'chromium', shard: '1/2', cases: 4, assignment: unmeasuredShard, mine: unmeasuredShard.shards[0] })
    .includes(unmeasuredNotice([`${name('four')} (40 s)`]).join('\n')));
  // A case reported twice is called out, and kept out of the reusable durations.
  const twice = compare(matrix, [blob({ results: [{ title: 'one', seconds: 5 }] }), blob({ results: [{ title: 'one', seconds: 6 }] })], { timings: recorded, find });
  assert.deepEqual(twice.engines[0].repeated, [name('one')]);
  assert.equal(twice.durations.chromium[name('one')], undefined);
  assert.match(markdown(twice), /executed more than once/);
  assert.match(markdown(compare(matrix, [], { timings: { ...timings({}), problem: 'ENOENT' }, find })), /Recorded durations unavailable: ENOENT/);
});

test('the shard report reads only this run\'s top-level blob reports', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-own-reports-'));
  try {
    for (const file of ['report-chromium-1.zip', 'source-123.zip', 'report-standalone.zip', 'notes.txt']) fs.writeFileSync(path.join(directory, file), '');
    // As merge-reports leaves the directory after a failed run: each report's
    // attachments extracted beside it, a retained trace among them.
    fs.mkdirSync(path.join(directory, 'resources'));
    fs.writeFileSync(path.join(directory, 'resources', '7990a62a4a48c34c.zip'), 'trace');
    fs.writeFileSync(path.join(directory, 'report-chromium-1.jsonl'), '');
    assert.deepEqual(ownReports(directory).map(file => path.basename(file)), ['report-chromium-1.zip', 'report-standalone.zip']);
    // Reading that trace as a report is what aborted the comparison.
    const read = file => readBlob(file, name => (name.includes('resources') ? '' : events({ results: [{ title: 'one', seconds: 3 }] })));
    assert.throws(() => read(path.join(directory, 'resources', '7990a62a4a48c34c.zip')), /not a Playwright blob report/);
    assert.equal(ownReports(directory).map(read).length, 2);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('workflow browser jobs run exactly their assigned list under the planned selection', () => {
  const workflow = require('js-yaml').load(fs.readFileSync('.github/workflows/pages.yml', 'utf8'));
  const job = workflow.jobs['browser-tests'];
  const assignIndex = job.steps.findIndex(step => /scripts\/ci-shard\.cjs/.test(step.run || ''));
  const run = job.steps[assignIndex + 1];
  assert.equal(job.steps[assignIndex].run, 'node scripts/ci-shard.cjs "${{ matrix.project }}" "${{ matrix.shard }}"');
  assert.match(run.run, /playwright test --project="\$\{\{ matrix\.project \}\}" --test-list=\.context\/shard-tests\.txt\s*$/);
  // Native sharding on top of the list would silently drop most assigned cases.
  assert(!/--shard\b/.test(JSON.stringify(workflow)), 'No job combines native sharding with the assignment');
  // Discovery for the assignment and the run itself see one selection.
  for (const name of ['ORRERY_TEST_GROUPS', 'ORRERY_TEST_MODE', 'ORRERY_PREVIOUS_COVERAGE']) {
    assert.equal(job.env[name], '${{ needs.plan.outputs.' + { ORRERY_TEST_GROUPS: 'groups', ORRERY_TEST_MODE: 'mode', ORRERY_PREVIOUS_COVERAGE: 'previous' }[name] + ' }}');
    assert.equal(job.steps[assignIndex].env?.[name], undefined);
    assert.equal(run.env[name], undefined);
  }
  assert.equal(job.steps[assignIndex].env.BROWSERS, run.env.BROWSERS);
  // The report recomputes the same assignment, so it needs the same selection
  // and matrix; it runs after the HTML report is uploaded and is not a gate.
  const report = workflow.jobs.report;
  const compareIndex = report.steps.findIndex(step => /ci-timings\.cjs report/.test(step.run || ''));
  assert(compareIndex > report.steps.findIndex(step => step.with?.name === 'browser-test-report'));
  assert.deepEqual(report.steps[compareIndex].env, { CI_MATRIX: '${{ needs.plan.outputs.matrix }}', ORRERY_TEST_GROUPS: job.env.ORRERY_TEST_GROUPS,
    ORRERY_TEST_MODE: job.env.ORRERY_TEST_MODE, ORRERY_PREVIOUS_COVERAGE: job.env.ORRERY_PREVIOUS_COVERAGE });
  assert(!workflow.jobs.ci.needs.includes('report'), 'Shard balance never decides the required gate');
  // Nor may an error in the comparison turn an otherwise passing run red, or
  // keep its evidence from being uploaded.
  assert.equal(report.steps[compareIndex]['continue-on-error'], true);
  assert.equal(report.steps[compareIndex + 1].with.name, 'shard-timings');
  assert.equal(report.steps[compareIndex + 1].if, 'always()');
});
