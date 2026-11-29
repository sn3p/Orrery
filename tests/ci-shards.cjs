// Duration-aware shard assignment, shared by the workflow, the timing report
// and their regressions. Native --shard splits the file order into equal case
// counts, which put nearly every expensive case in the first shards. Here each
// job discovers the selected cases with Playwright itself and takes its share
// of one deterministic assignment based on recorded hosted durations.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const timingsFile = path.join(__dirname, 'shard-timings.json');
const delimiter = ' › ';
const key = row => [row.file, ...row.titlePath].join(delimiter);

function validate(data) {
  const fail = message => { throw new Error(`Invalid shard timings: ${message}`); };
  if (data?.version !== 1) fail('unsupported version');
  if (!Array.isArray(data.sources) || !data.sources.length) fail('missing sources');
  for (const source of data.sources) {
    if (!Number.isSafeInteger(source?.run) || !/^[a-f0-9]{40}$/.test(source.sha || '')
      || typeof source.environment !== 'string' || !source.environment) fail('incomplete source provenance');
  }
  if (!data.engines || typeof data.engines !== 'object' || Array.isArray(data.engines)) fail('missing engines');
  for (const [project, cases] of Object.entries(data.engines)) {
    if (!cases || typeof cases !== 'object' || Array.isArray(cases)) fail(`${project} is not a case map`);
    for (const [name, seconds] of Object.entries(cases)) {
      if (!Number.isFinite(seconds) || seconds <= 0) fail(`${project}: ${name} has no positive duration`);
    }
  }
  return data;
}

// A missing or damaged file must never remove a test from CI. Every case then
// counts as unmeasured and the problem is reported beside the assignment.
function loadTimings(file = timingsFile) {
  try { return { ...validate(JSON.parse(fs.readFileSync(file, 'utf8'))), problem: null }; }
  catch (error) { return { version: 1, sources: [], engines: {}, problem: error.message }; }
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

// Unmeasured cases are deliberately overestimated, so the shard receiving a new
// or renamed case is lighter than predicted rather than the slowest one.
const fallbackSeconds = 60;
function estimate(name, project, timings) {
  const measured = timings.engines[project]?.[name];
  if (measured !== undefined) return { seconds: measured, measured: true };
  const elsewhere = Object.entries(timings.engines).filter(([other]) => other !== project)
    .map(([, cases]) => cases[name]).filter(seconds => seconds !== undefined);
  if (elsewhere.length) return { seconds: Math.max(...elsewhere), measured: false };
  const known = Object.values(timings.engines[project] || {});
  return { seconds: known.length ? percentile(known, 0.9) : fallbackSeconds, measured: false };
}

// Longest case first into the lightest shard. Ties resolve by name and shard
// number, so every job of a run derives the same partition independently.
function assign(cases, project, count, timings = loadTimings()) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`Invalid shard count: ${count}`);
  const names = cases.map(key);
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate) throw new Error(`Ambiguous test identity in ${project}: ${duplicate}`);
  const estimated = cases.map(row => ({ ...row, key: key(row), ...estimate(key(row), project, timings) }))
    .sort((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : 1));
  const shards = Array.from({ length: count }, () => ({ seconds: 0, cases: [] }));
  for (const row of estimated) {
    const lightest = shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best));
    lightest.seconds += row.seconds;
    lightest.cases.push(row);
  }
  return { shards, unmeasured: estimated.filter(row => !row.measured).map(row => row.key).sort(), problem: timings.problem };
}

// Playwright's --test-list format; a description selects an exact title path.
function testList(project, cases) {
  for (const row of cases) {
    if ([row.file, ...row.titlePath].some(part => /[›\n]/.test(part) || part !== part.trim())) {
      throw new Error(`Test title cannot be written to a test list: ${key(row)}`);
    }
  }
  return cases.map(row => `[${project}]${delimiter}${key(row)}\n`).join('');
}

function parseShard(value) {
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(value || '');
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`Invalid shard: ${value}`);
  return { current: Number(match[1]), total: Number(match[2]) };
}

// Actual Playwright discovery under the caller's selection environment
// (groups, mode, reused coverage), never a second inventory to keep in step.
function discover(project, { args = [], env = process.env, execute = execFileSync } = {}) {
  const report = JSON.parse(execute(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--list',
    '--reporter=json', `--project=${project}`, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env }));
  if (report.errors?.length) throw new Error(`Test discovery failed: ${JSON.stringify(report.errors)}`);
  const rows = [];
  const visit = (suite, parents) => {
    for (const spec of suite.specs || []) {
      for (const item of spec.tests) {
        if (item.projectName === project) rows.push({ id: spec.id, file: spec.file, titlePath: [...parents, spec.title] });
      }
    }
    // Playwright leaves an untitled describe out of a test's title path.
    for (const child of suite.suites || []) visit(child, child.title ? [...parents, child.title] : parents);
  };
  for (const file of report.suites || []) visit(file, []);
  return rows;
}

// One wording, and one command, wherever unmeasured cases are reported.
const rebalanceCommand = 'npm run test:rebalance -- <full run id>...';
function unmeasuredNotice(names) {
  if (!names.length) return [];
  return ['', `${names.length} case(s) have no recorded duration and use a conservative estimate. Refresh with \`${rebalanceCommand}\`:`,
    ...names.map(name => `- ${name}`)];
}

module.exports = { timingsFile, delimiter, key, validate, loadTimings, estimate, assign, testList, parseShard, discover,
  rebalanceCommand, unmeasuredNotice };
