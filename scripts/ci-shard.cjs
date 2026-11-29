// Write the --test-list for one browser job: node scripts/ci-shard.cjs <project> <current/total>
const fs = require('node:fs');
const path = require('node:path');
const { assign, discover, loadTimings, parseShard, testList } = require('../tests/ci-shards.cjs');

function select(project, shard, { output = '.context/shard-tests.txt', timings = loadTimings(), find = discover } = {}) {
  const { current, total } = parseShard(shard);
  const cases = find(project);
  const assignment = assign(cases, project, total, timings);
  const mine = assignment.shards[current - 1];
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, testList(project, mine.cases));
  // Playwright must resolve the list to precisely the assigned cases. A title
  // it cannot match would otherwise leave a test out while the job stays green.
  const resolved = find(project, { args: [`--test-list=${output}`] }).map(row => row.id).sort();
  const expected = mine.cases.map(row => row.id).sort();
  if (resolved.length !== expected.length || resolved.some((id, index) => id !== expected[index])) {
    throw new Error(`Shard ${shard} of ${project}: Playwright resolved ${resolved.length} cases from ${output}, expected ${expected.length}. `
      + 'A test title must not equal a describe title beside it, and tests must be declared in their own spec file.');
  }
  return { project, shard, output, cases: cases.length, assignment, mine };
}

function summary({ project, shard, cases, assignment, mine }) {
  const loads = assignment.shards.map(entry => Math.round(entry.seconds));
  const lines = [`### ${project} shard ${shard}: ${mine.cases.length} of ${cases} cases, predicted ${Math.round(mine.seconds)} s`, '',
    `Predicted seconds per shard: ${loads.join(' / ')}.`];
  if (assignment.problem) lines.push('', `Recorded durations unavailable (${assignment.problem}); every case is assigned from a default estimate.`);
  const unmeasured = mine.cases.filter(row => !row.measured);
  if (unmeasured.length) {
    lines.push('', `${unmeasured.length} case(s) here have no recorded duration and use a conservative estimate. Refresh with \`npm run test:rebalance\`:`,
      ...unmeasured.map(row => `- ${row.key} (${Math.round(row.seconds)} s)`));
  }
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  const [project, shard] = process.argv.slice(2);
  const result = select(project, shard);
  const text = summary(result);
  console.log(text);
  if (result.assignment.problem) console.log(`::warning title=Shard timings unavailable::${result.assignment.problem}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}
module.exports = { select, summary };
