import test from 'node:test';
import assert from 'node:assert/strict';

const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// Use the actual App seek/acquisition/frame transaction with an inert renderer.
// No network, graphics context or browser is needed to observe publication.
async function withApp(run) {
  const previousWindow = globalThis.window, previousDocument = globalThis.document;
  const head = { appendChild() {} };
  globalThis.window = { devicePixelRatio: 1, removeEventListener() {} };
  globalThis.document = {
    hidden: false, documentElement: {}, head,
    createElement() { return { setAttribute() {}, style: {}, innerHTML: '' }; },
    getElementsByTagName(name) { return name === 'head' ? [head] : []; },
    addEventListener() {}, removeEventListener() {},
    getElementById() { return null; }, querySelector() { return null; },
  };
  let app;
  try {
    const { default: App } = await import('../src/unified/App.js');
    app = new App({ container: {}, autoRender: false, jedDelta: 0, holdAtPresent: false });
    app.stats = { reset() {}, update() {}, fps: 0 };
    app.renderer = {
      frameState: { ...app.frameState, count: 0, visibleCount: 0 },
      captureFrame() {},
      update(state) { this.frameState = { ...state, count: 0, visibleCount: 0 }; return 0; },
      render() { return 0; }, destroy() {},
    };
    app.appliedPixelRatio = app.effectivePixelRatio;
    app.nativePixelRatio = 1;
    app.initialized = true;
    app._cometsShown = true;
    await run(app);
  } finally {
    app?.destroy();
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
  }
}

function sourceFor(app, loadWindow) {
  const row = {
    id: '2P', designation: '2P', name: 'Example', trajectory: {},
    coverage: [{ start: app.jed - 100000, end: app.jed + 100000, end_inclusive: true }],
    assessment: { state: 'available', scope: [] },
  };
  return { info: { objects: [row] }, getObject: () => row, close() {}, loadWindow };
}

function commitSeek(app, target) {
  app.seekJed(target, { scrub: true, share: false });
  app.renderFrame();
  assert.equal(app.jed, target);
  assert.equal(app.pendingSeek, null, 'The real frame receipt commits the target');
}

for (const failOldWindow of [false, true]) {
  test(`source opening during a pending seek cannot publish an old-date ${failOldWindow ? 'failure' : 'window'}`, () => withApp(async app => {
    const opening = deferred(), calls = [], target = app.jed + 10000;
    const source = sourceFor(app, async (id, options) => {
      calls.push(options);
      if (failOldWindow && options.end < target) throw Error('obsolete window failed');
      return { segments: [] };
    });
    app.cometAcquisition.replace(() => opening.promise);
    const acquiring = app.acquireComets();
    app.seekJed(target, { scrub: true, defer: true, share: false });
    opening.resolve(source);
    await acquiring;
    assert.equal(app.cometDiscoveryState, 'ready', 'Discovery may finish while presentation waits');
    assert.equal(calls.length, 0, 'An uncommitted seek must not relabel the old date with its new token');
    assert.equal(app.cometAcquisition.data['2P'], undefined);
    assert.notEqual(app.cometAcquisition.states['2P'], 'error');
    commitSeek(app, target);
    await turn();
    assert.equal(calls.length, 1, 'The committed target starts acquisition');
    assert(calls[0].start <= target && target <= calls[0].end);
    assert.equal(app.cometAcquisition.states['2P'], 'ready');
  }));
}

test('source opening after the latest target committed resumes without another frame', () => withApp(async app => {
  const opening = deferred(), calls = [], target = app.jed + 10000;
  const source = sourceFor(app, async (id, options) => { calls.push(options); return { segments: [] }; });
  app.cometAcquisition.replace(() => opening.promise);
  const acquiring = app.acquireComets();
  commitSeek(app, target);
  assert.equal(calls.length, 0);
  opening.resolve(source);
  await acquiring;
  await turn();
  assert.equal(calls.length, 1, 'The source continuation resumes the already committed latest intent');
  assert(calls[0].start <= target && target <= calls[0].end);
  assert.equal(app.cometAcquisition.selection.context.seekGeneration, app.seekGeneration);
  assert.equal(app.cometAcquisition.states['2P'], 'ready');
}));

test('an explicit comet retry during a pending seek follows its committed target', () => withApp(async app => {
  const calls = [], target = app.jed + 10000;
  let fail = true;
  const source = sourceFor(app, async (id, options) => {
    calls.push(options);
    if (fail) throw Error('initial window failed');
    return { segments: [] };
  });
  app.cometAcquisition.replace(async () => source);
  await app.acquireComets();
  assert.equal(app.cometAcquisition.states['2P'], 'error');
  fail = false;
  app.seekJed(target, { scrub: true, defer: true, share: false });
  await app.loadComets();
  assert.equal(calls.length, 1, 'Retry waits for the requested date instead of loading the old date');
  commitSeek(app, target);
  await turn();
  assert.equal(calls.length, 2, 'Deferral must retain the explicit retry despite the settled error');
  assert(calls[1].start <= target && target <= calls[1].end);
  assert.equal(app.cometAcquisition.states['2P'], 'ready');
}));

test('a whole-series source opening during a pending seek still acquires reusable data', () => withApp(async app => {
  const opening = deferred(), target = app.jed + 10000;
  const series = { start: app.jed, step: 10000, states: [[0, 0, 0, 1, 0, 0], [1, 0, 0, 1, 0, 0]] };
  let calls = 0;
  const source = {
    info: { objects: [{ id: '2P', coverage: [app.jed, target] }] }, close() {},
    async load() { calls++; return { series }; },
  };
  app.cometAcquisition.replace(() => opening.promise);
  const acquiring = app.acquireComets();
  app.seekJed(target, { scrub: true, defer: true, share: false });
  opening.resolve(source);
  await acquiring;
  assert.equal(calls, 1, 'Whole-series data is independent of the pending date');
  assert.equal(app.cometAcquisition.data['2P'], series);
  commitSeek(app, target);
  await turn();
  assert.equal(calls, 1, 'The committed date reuses the complete series');
}));

for (const action of ['select', 'retry']) {
  test(`a whole-series ${action} during a pending seek acquires reusable data`, () => withApp(async app => {
    const target = app.jed + 10000, series = { segments: [] };
    let calls = 0, fail = action === 'retry';
    const source = {
      info: { objects: [{ id: '2P', coverage: [app.jed, target] }] }, close() {},
      async load() { calls++; if (fail) throw Error('initial series failed'); return { series }; },
    };
    app.cometAcquisition.replace(async () => source);
    if (action === 'select') app.restoreCometSelection([]);
    await app.acquireComets();
    assert.equal(calls, action === 'retry' ? 1 : 0);
    app.seekJed(target, { scrub: true, defer: true, share: false });
    fail = false;
    if (action === 'retry') await app.loadComets();
    else { app.restoreCometSelection(['2P']); await turn(); }
    assert.equal(calls, action === 'retry' ? 2 : 1, 'Pending date must not strand whole-series selection or retry');
    assert.equal(app.cometAcquisition.data['2P'], series);
    assert.equal(app.cometAcquisition.states['2P'], 'ready');
  }));
}
