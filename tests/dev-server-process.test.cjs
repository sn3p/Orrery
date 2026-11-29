const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const execute = promisify(execFile);

async function until(check) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    assert(Date.now() < deadline, 'Timed out waiting for the dev-server subprocess');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

for (const ending of ['execFile timeout', 'SIGTERM', 'browser failure']) {
  test(`next-dev cleans its detached server and retains logs after ${ending}`, { timeout: 20000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orrery-dev-process-'));
    let runner;
    t.after(() => {
      if (runner && runner.exitCode === null) runner.kill('SIGKILL');
      const pidFile = path.join(root, 'server.pid');
      if (fs.existsSync(pidFile)) {
        try { process.kill(-Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    const output = path.join(root, 'output');
    const logFile = path.join(output, 'server.log');
    const portFile = path.join(root, 'port');
    const descendant = path.join(root, 'descendant.cjs');
    fs.writeFileSync(descendant, `
      const server = require('node:net').createServer(socket => socket.end());
      process.on('SIGTERM', () => {});
      server.listen(0, '127.0.0.1', () => {
        require('node:fs').writeFileSync(${JSON.stringify(portFile)}, String(server.address().port));
        console.log('http://127.0.0.1:' + server.address().port + '/');
        console.error('retained descendant diagnostic');
      });
    `);
    // Exercise next-dev's actual npm -> server process boundary without starting
    // a browser or recompiling the app. Both processes resist SIGTERM so the
    // bounded process-group fallback has to close the descendant's real port.
    fs.writeFileSync(path.join(root, 'npm'), `#!/usr/bin/env node
      require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'server.pid'))}, String(process.pid));
      require('node:child_process').spawn(process.execPath, [${JSON.stringify(descendant)}], { stdio: 'inherit' });
      process.on('SIGTERM', () => {});
    `, { mode: 0o755 });
    const source = `require(${JSON.stringify(path.join(__dirname, 'next-dev.cjs'))}).run({
      output: ${JSON.stringify(output)},
      browser: { newPage() { ${ending === 'browser failure' ? "throw new Error('planned browser failure');" : 'return new Promise(() => {});'} } }
    }).catch(error => { console.error(error.message); process.exitCode = 1; });`;
    const execution = execute(process.execPath, ['-e', source], {
      env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, CATALOG_CONFIG: '' },
      timeout: 5000,
    });
    // Attach rejection handling immediately, including when startup fails.
    const result = execution.then(() => null, error => error);
    runner = execution.child;
    await until(() => fs.existsSync(portFile));
    const port = Number(fs.readFileSync(portFile, 'utf8'));
    if (ending === 'SIGTERM') execution.child.kill('SIGTERM');
    const error = await result;
    assert(error, 'The interrupted or failed runner must fail');
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); reject(new Error('Detached descendant still accepts connections')); });
      socket.once('error', error => { try { assert.equal(error.code, 'ECONNREFUSED'); resolve(); } catch (failure) { reject(failure); } });
    });
    if (ending === 'execFile timeout') assert.equal(error.killed, true);
    else if (ending === 'SIGTERM') assert.equal(error.code, 143);
    else assert.match(error.stderr, /planned browser failure/);
    assert.match(fs.readFileSync(logFile, 'utf8'), /retained descendant diagnostic/);
  });
}

test('next-dev waits keep polling in a reloaded document whose bundle has not run', () => {
  const vm = require('node:vm');
  const { probe } = require('./next-dev.cjs');
  const evaluate = (predicate, window, ...args) => vm.runInNewContext(`(${predicate})(...args)`, { window, args });
  // Nightly 46141818179: the former wait named the probe as a bare identifier,
  // which throws in that document and rejected page.waitForFunction. This first
  // assertion shows the harness reproduces that; the loop then holds every
  // predicate the test actually polls to returning false there instead.
  assert.throws(() => evaluate(previous => previewProbe.reloaded && previewProbe.documentId !== previous, {}, 'first'),
    /previewProbe is not defined/);
  for (const [name, predicate] of Object.entries(probe)) assert.equal(evaluate(predicate, {}, 'first'), false, name);
  const loaded = previewProbe => ({ previewProbe });
  assert.equal(evaluate(probe.value, loaded({ value: 'first edit' }), 'first edit'), true);
  assert.equal(evaluate(probe.value, loaded({ value: 'initial' }), 'first edit'), false);
  assert.equal(evaluate(probe.reloaded, loaded({ reloaded: true, documentId: 'second' }), 'first'), true);
  assert.equal(evaluate(probe.reloaded, loaded({ reloaded: true, documentId: 'first' }), 'first'), false, 'Still the edited document');
  assert.equal(evaluate(probe.reloaded, loaded({ documentId: 'second' }), 'first'), false, 'A reload without the unaccepted edit');
  assert.equal(evaluate(probe.retained, loaded({ reloaded: true })), true);
  assert.equal(evaluate(probe.retained, loaded({})), false);
  assert.equal(evaluate(probe.sceneComplete, loaded({ app: {} })), false);
  assert.equal(evaluate(probe.sceneComplete, loaded({ app: { catalogLoader: { sceneComplete: () => false } } })), false);
  assert.equal(evaluate(probe.sceneComplete, loaded({ app: { catalogLoader: { sceneComplete: () => true } } })), true);
  const source = fs.readFileSync(require.resolve('./next-dev.cjs'), 'utf8');
  assert(!/waitForFunction\((?!probe\.)[^\n]*previewProbe/.test(source), 'Every wait on the probe uses a reload-tolerant predicate');
  // Run 45964017386: the dev server watches dist and reloads the page when the
  // retired-payload check writes there, destroying a document read in flight.
  const read = source.indexOf(`page.$$eval('link[rel="icon"]'`);
  assert(read > 0 && read < source.indexOf(`fs.writeFileSync('dist/'`), 'The document is read before dist is modified');
  assert.equal(source.slice(source.indexOf(`fs.writeFileSync('dist/'`)).search(/page\.(?:\$\$?eval|evaluate|waitForFunction|locator)\(/), -1,
    'No document evaluation follows the dist changes');
});
