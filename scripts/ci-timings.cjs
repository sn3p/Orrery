// Recorded hosted durations behind the shard assignment.
//   node scripts/ci-timings.cjs record <run-id>...   refresh tests/shard-timings.json (npm run test:rebalance)
//   node scripts/ci-timings.cjs report <blob-dir>    predicted versus observed loads of the current run
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { assign, delimiter, discover, key, loadTimings, rebalanceCommand, timingsFile, unmeasuredNotice, validate } = require('../tests/ci-shards.cjs');

const projects = ['chromium', 'firefox', 'webkit', 'chromium-only'];
const round = seconds => Math.round(seconds * 10) / 10;
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function zips(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? zips(file) : entry.name.endsWith('.zip') ? [file] : [];
  }).sort();
}

// One Playwright blob report: its provenance and every finished test.
function readBlob(zip, unpack = file => execFileSync('unzip', ['-p', file, 'report.jsonl'], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 })) {
  const blob = { file: zip, environment: null, sha: null, run: null, tests: [] };
  const identities = new Map();
  for (const line of unpack(zip).split('\n')) {
    if (!line) continue;
    const { method, params } = JSON.parse(line);
    if (method === 'onBlobReportMetadata') blob.environment = params.userAgent;
    else if (method === 'onConfigure') {
      const metadata = params.config.metadata || {};
      blob.sha = metadata.gitCommit?.hash || metadata.ci?.commitHash || null;
      blob.run = Number(/\/runs\/(\d+)/.exec(metadata.ci?.buildHref || '')?.[1]) || null;
    } else if (method === 'onProject') {
      for (const file of params.project.suites) {
        const visit = (suite, parents) => {
          for (const entry of suite.entries || []) {
            if (entry.testId) identities.set(entry.testId, { project: params.project.name, file: file.title, titlePath: [...parents, entry.title] });
            else visit(entry, entry.title ? [...parents, entry.title] : parents);
          }
        };
        visit(file, []);
      }
    } else if (method === 'onTestEnd') {
      const identity = identities.get(params.test.testId);
      if (!identity) throw new Error(`${zip}: result for an undeclared test ${params.test.testId}`);
      blob.tests.push({ ...identity, key: key(identity), seconds: params.result.duration / 1000, status: params.result.status });
    }
  }
  if (!blob.environment) throw new Error(`${zip}: not a Playwright blob report`);
  return blob;
}

// Median passing duration per case over the given runs. Failed and timed-out
// results describe the failure, not the case, and are left out.
function combine(blobs) {
  const samples = {}, sources = new Map();
  for (const blob of blobs) {
    if (!blob.run || !/^[a-f0-9]{40}$/.test(blob.sha || '')) throw new Error(`${blob.file}: report lacks its run and revision`);
    const source = sources.get(blob.run) || { run: blob.run, sha: blob.sha, environments: new Set() };
    if (source.sha !== blob.sha) throw new Error(`Run ${blob.run} mixes revisions`);
    source.environments.add(blob.environment);
    sources.set(blob.run, source);
    for (const test of blob.tests) {
      if (test.status !== 'passed' || !projects.includes(test.project)) continue;
      const runs = ((samples[test.project] ||= {})[test.key] ||= new Map());
      if (runs.has(blob.run)) throw new Error(`Run ${blob.run} executed ${test.project}: ${test.key} more than once`);
      runs.set(blob.run, test.seconds);
    }
  }
  const engines = {};
  for (const project of projects.filter(name => samples[name])) {
    engines[project] = Object.fromEntries(Object.keys(samples[project]).sort()
      .map(name => [name, Math.max(0.1, round(median([...samples[project][name].values()])))]));
  }
  return { version: 1, sources: [...sources.values()].sort((a, b) => a.run - b.run)
    .map(source => ({ run: source.run, sha: source.sha, environment: [...source.environments].sort().join('; ') })), engines };
}

function record(runs, { output = timingsFile, find = discover, read = readBlob, download = (run, directory) =>
  execFileSync('gh', ['run', 'download', String(run), '--pattern', 'playwright-blob-*', '--dir', directory], { stdio: 'inherit' }) } = {}) {
  if (!runs.length || runs.some(run => !/^[1-9][0-9]*$/.test(run))) throw new Error(`Usage: ${rebalanceCommand}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-shard-timings-'));
  try {
    const blobs = runs.flatMap(run => {
      const directory = path.join(root, run);
      download(run, directory);
      const found = (fs.existsSync(directory) ? zips(directory) : []).map(file => read(file));
      if (!found.length) throw new Error(`Run ${run}: no Playwright blob reports to read`);
      if (found.some(blob => blob.run !== Number(run))) throw new Error(`Run ${run}: a downloaded report belongs to another run`);
      return found;
    });
    const data = validate(combine(blobs));
    // Compare with the complete current inventory: recorded cases that no
    // longer exist are dropped, current cases without a duration are listed.
    const env = { ...process.env };
    for (const name of ['BROWSERS', 'ORRERY_TEST_GROUPS', 'ORRERY_TEST_MODE', 'ORRERY_PREVIOUS_COVERAGE']) delete env[name];
    const dropped = [], unmeasured = [], previous = loadTimings(output);
    for (const project of projects) {
      const current = new Set(find(project, { env }).map(key));
      for (const name of Object.keys(data.engines[project] || {})) {
        if (!current.has(name)) { delete data.engines[project][name]; dropped.push(`${project}: ${name}`); }
      }
      for (const name of current) if (data.engines[project]?.[name] === undefined) unmeasured.push(`${project}: ${name}`);
      // A routine, draft or failed run does not measure every case. Writing it
      // would replace a known duration with an estimate, so compare the cases
      // themselves: an equal count can hide one lost and one gained.
      const lost = [...current].filter(name => previous.engines[project]?.[name] !== undefined && data.engines[project]?.[name] === undefined).sort();
      if (lost.length) {
        throw new Error(`${project}: these runs have no passing result for ${lost.length} case(s) with a recorded duration (${lost.slice(0, 3).join('; ')}${lost.length > 3 ? '; …' : ''}). `
          + 'Use successful full runs (nightly, manual or readiness).');
      }
    }
    fs.writeFileSync(output, `${JSON.stringify(data, null, 2)}\n`);
    return { data, dropped, unmeasured };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// This run's blob reports lie directly in the merged directory. Reports of an
// earlier run reused for coverage are copied in as source-*.zip and are not
// part of this run's shards. merge-reports has by then extracted every report's
// attachments into resources/, where a retained failure trace is also a ZIP:
// not a report, and never to be read as one.
const ownReports = directory => fs.readdirSync(directory, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.zip') && !entry.name.startsWith('source-'))
  .map(entry => path.join(directory, entry.name)).sort();

function compare(matrix, blobs, { timings = loadTimings(), find = discover } = {}) {
  const observed = {};
  for (const test of blobs.flatMap(blob => blob.tests)) ((observed[test.project] ||= {})[test.key] ||= []).push(test);
  const engines = [];
  for (const project of [...new Set(matrix.include.map(job => job.project))]) {
    const count = matrix.include.filter(job => job.project === project).length;
    const { shards, unmeasured } = assign(find(project), project, count, timings);
    const missing = [], repeated = [];
    const rows = shards.map((shard, index) => {
      let seconds = 0;
      for (const row of shard.cases) {
        const results = observed[project]?.[row.key] || [];
        if (!results.length) missing.push(row.key);
        if (results.length > 1) repeated.push(row.key);
        seconds += results.reduce((total, result) => total + result.seconds, 0);
      }
      return { shard: `${index + 1}/${count}`, cases: shard.cases.length, predicted: round(shard.seconds), observed: round(seconds) };
    });
    const loads = rows.map(row => row.observed);
    const mean = loads.reduce((total, seconds) => total + seconds, 0) / count;
    engines.push({ project, shards: rows, slowestOverMean: count > 1 && mean > 0 ? Math.round(Math.max(...loads) / mean * 100) / 100 : null,
      unmeasured, missing: missing.sort(), repeated: repeated.sort() });
  }
  const durations = Object.fromEntries(engines.filter(engine => observed[engine.project]).map(engine => [engine.project, observed[engine.project]]).map(([project, cases]) => [project, Object.fromEntries(
    Object.entries(cases).filter(([, results]) => results.length === 1 && results[0].status === 'passed')
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, [result]]) => [name, round(result.seconds)]))]));
  const first = blobs[0] || {};
  return { version: 1, run: first.run || null, sha: first.sha || null,
    environment: [...new Set(blobs.map(blob => blob.environment))].sort().join('; '), timingSources: timings.sources, problem: timings.problem, engines, durations };
}

// One imbalanced run is noise. The limit only marks the row, so a repeated mark
// across runs is the signal to run the rebalance command; it never fails CI.
const imbalance = 1.25;
function markdown(report) {
  const lines = ['## Shard balance', '',
    'Predicted from the recorded durations in `tests/shard-timings.json`; observed in this run. Seconds of test execution per shard.', '',
    '| Project | Predicted | Observed | Slowest / mean | Note |', '|---|---|---|---|---|'];
  for (const engine of report.engines) {
    const notes = [];
    if (engine.slowestOverMean > imbalance) notes.push(`above ${imbalance}`);
    if (engine.unmeasured.length) notes.push(`${engine.unmeasured.length} unmeasured`);
    if (engine.missing.length) notes.push(`${engine.missing.length} not executed`);
    if (engine.repeated.length) notes.push(`${engine.repeated.length} executed more than once`);
    lines.push(`| ${engine.project} | ${engine.shards.map(row => Math.round(row.predicted)).join(' / ')} | ${engine.shards.map(row => Math.round(row.observed)).join(' / ')} | ${engine.slowestOverMean ?? 'n/a'} | ${notes.join('; ')} |`);
  }
  const list = (title, pick) => {
    const rows = report.engines.flatMap(engine => pick(engine).map(name => `- ${engine.project}${delimiter}${name}`));
    if (rows.length) lines.push('', title, ...rows);
  };
  if (report.problem) lines.push('', `Recorded durations unavailable: ${report.problem}`);
  lines.push(...unmeasuredNotice(report.engines.flatMap(engine => engine.unmeasured.map(name => `${engine.project}${delimiter}${name}`))));
  list('Selected cases with no result in this run:', engine => engine.missing);
  list('Cases with more than one result in this run:', engine => engine.repeated);
  return `${lines.join('\n')}\n`;
}

function main([command, ...args]) {
  if (command === 'record') {
    const { data, dropped, unmeasured } = record(args);
    console.log(`Recorded ${Object.values(data.engines).reduce((total, cases) => total + Object.keys(cases).length, 0)} case durations from run(s) ${data.sources.map(source => source.run).join(', ')}.`);
    for (const name of dropped) console.log(`Dropped (no longer in the suite): ${name}`);
    for (const name of unmeasured) console.log(`Unmeasured (keeps a conservative estimate): ${name}`);
  } else if (command === 'report') {
    const [directory, output = '.context/shard-report/shard-report.json'] = args;
    const report = compare(JSON.parse(process.env.CI_MATRIX), ownReports(directory).map(file => readBlob(file)));
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
    const text = markdown(report);
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  } else throw new Error('Usage: ci-timings.cjs record <run-id>... | report <blob-dir> [output.json]');
}
if (require.main === module) main(process.argv.slice(2));
module.exports = { readBlob, combine, record, compare, markdown, ownReports, zips, imbalance };
