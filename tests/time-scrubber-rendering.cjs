const assert = require('node:assert/strict');
const fs = require('node:fs');

// Run on the real bundled scene installed by time-scrubber.cjs. No images or
// network listener: draw receipts, scene state and native invalidations suffice.
async function run(page) {
  const viewport = page.viewportSize();
  let jsonRequests = 0;
  const requested = request => { if (/\.json(?:\?|$)/.test(request.url())) jsonRequests++; };
  page.on('request', requested);
  await page.evaluate(() => {
    const app = window.catalogTest.app, scrubber = app.gui.timeline.scrubber;
    const render = app.renderer.render, didRender = scrubber.didRender;
    window.scrubRendering = { draws: 0, samples: 0, jed: app.jed,
      count: app.asteroidsDiscovered, date: document.getElementById('orrery-date').textContent,
      restore() { app.renderer.render = render; scrubber.didRender = didRender; } };
    app.renderer.render = function (...args) {
      window.scrubRendering.draws++;
      return render.apply(this, args);
    };
    scrubber.didRender = function (...args) {
      window.scrubRendering.samples++;
      return didRender.apply(this, args);
    };
    app.seekJed(app.jed + 10, { scrub: true, defer: true, share: false });
    if (app.cometAcquisition.seekGeneration !== app.seekGeneration) {
      throw Error('Deferred date intent did not immediately invalidate obsolete comet completions');
    }
  });
  const check = async label => {
    const state = await page.evaluate(() => {
      const app = window.catalogTest.app, probe = window.scrubRendering;
      const before = probe.draws;
      app.renderFrame();
      return { draws: probe.draws - before, jed: app.jed, scene: app.renderer.frameState.jed,
        pending: app.requestedJed, count: app.asteroidsDiscovered,
        hud: document.getElementById('orrery-date').textContent, samples: probe.samples,
        originalJed: probe.jed, originalCount: probe.count, originalDate: probe.date };
    });
    assert(state.draws > 0, `${label} repaints the committed scene during deferred input`);
    assert.equal(state.jed, state.originalJed);
    assert.equal(state.scene, state.originalJed);
    assert.equal(state.pending, state.originalJed + 10);
    assert.equal(state.count, state.originalCount);
    assert.equal(state.hud, state.originalDate);
    assert.equal(state.samples, 0, 'A retained-scene repaint cannot tune scrub previews');
    assert.equal(jsonRequests, 0, 'View invalidations do not start deferred catalogue work');
  };
  try {
    await page.setViewportSize({ width: viewport.width - 80, height: viewport.height - 40 });
    await check('Resize');
    await page.evaluate(() => {
      const renderer = window.catalogTest.app.renderer, view = renderer.captureView();
      if (renderer.id === 'pixi' || 'scale' in view) view.scale *= 1.1;
      else view.zoom *= 1.1;
      renderer.restoreView(view);
      window.catalogTest.app.requestRender();
    });
    await check('Camera change');
    await page.evaluate(() => { const app = window.catalogTest.app; app.colorizeGroups = !app.colorizeGroups; });
    await check('Options change');
    await page.evaluate(() => {
      const app = window.catalogTest.app;
      app.seekJed(app.requestedJed, { scrub: true });
      app.renderFrame();
    });
    assert.equal(await page.evaluate(() => window.scrubRendering.samples), 1, 'The completed target contributes one timing sample');

    // Open a real streamed replacement but hold its manifest. With no active
    // streamed session, the old bundled scene can still produce a valid receipt.
    const url = 'https://scrubber.test/rendering-pending-latest.json';
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const pendingRoute = async route => { await gate; await route.abort('aborted').catch(() => {}); };
    await page.route(url, pendingRoute);
    try {
      const request = page.waitForRequest(url);
      await page.evaluate(url => {
        window.scrubRendering.samples = 0;
        window.scrubOpening = window.catalogTest.app.loadCatalog(null, { latest: url });
      }, url);
      await request;
      const result = await page.evaluate(() => {
        const app = window.catalogTest.app, jed = app.jed;
        app.seekJed(jed + 20, { scrub: true });
        app.renderFrame();
        return { jed, drawnJed: app.renderer.frameState.jed, currentJed: app.jed,
          requested: app.pendingSeek?.target, samples: window.scrubRendering.samples };
      });
      assert.equal(result.drawnJed, result.jed);
      assert.equal(result.currentJed, result.jed);
      assert.equal(result.requested, result.jed + 20);
      assert.equal(result.samples, 0, 'Bundled scene receipts during catalogue opening do not time the pending target');
    } finally {
      const rows = JSON.parse(fs.readFileSync('tests/fixtures/consumer-v1/ties/full/catalog.json'));
      await page.evaluate(rows => window.catalogTest.app.setAsteroids(rows), rows);
      release();
      await page.evaluate(() => window.scrubOpening);
      await page.unroute(url, pendingRoute);
    }
    await page.evaluate(() => {
      const app = window.catalogTest.app, acquisition = app.cometAcquisition;
      const previous = { shown: app._cometsShown, current: acquisition.current,
        acquire: app.acquireComets, key: app.cometWindowKey };
      let acquisitions = 0;
      try {
        app._cometsShown = true;
        acquisition.current = { getObject() {} };
        app.acquireComets = () => { acquisitions++; };
        const bucketStart = Math.floor(app.jed / 64) * 64;
        app.seekJed(bucketStart + 5, { scrub: true });
        app.renderFrame();
        app.seekJed(bucketStart + 6, { scrub: true, defer: true });
        app.renderFrame();
        if (acquisitions !== 1) throw Error('Deferred repaint must not acquire comets for the old date');
        app.seekJed(bucketStart + 6, { scrub: true });
        app.renderFrame();
        if (acquisitions !== 2) throw Error('Same-bucket explicit seeks must each acquire the newest comet intent');
      } finally {
        app._cometsShown = previous.shown;
        acquisition.current = previous.current;
        app.acquireComets = previous.acquire;
        app.cometWindowKey = previous.key;
      }
    });
  } finally {
    page.off('request', requested);
    await page.evaluate(() => window.scrubRendering.restore());
    await page.setViewportSize(viewport);
  }
}
module.exports = { run };
