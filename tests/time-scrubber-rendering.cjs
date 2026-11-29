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
      count: app.asteroidsDiscovered, elapsed: app.elapsed, date: document.getElementById('orrery-date').textContent,
      restore() { app.renderer.render = render; scrubber.didRender = didRender; } };
    app.renderer.render = function (...args) {
      window.scrubRendering.draws++;
      return render.apply(this, args);
    };
    scrubber.didRender = function (...args) {
      window.scrubRendering.samples++;
      return didRender.apply(this, args);
    };
    const committedJed = app.jed;
    app.jed = committedJed + 5; // Direct bundled seek has not drawn yet.
    app.seekJed(committedJed + 10, { scrub: true, defer: true, share: false });
    if (app.cometAcquisition.seekGeneration !== app.seekGeneration) {
      throw Error('Deferred date intent did not immediately invalidate obsolete comet completions');
    }
  });
  const check = async label => {
    const state = await page.evaluate(() => {
      const app = window.catalogTest.app, probe = window.scrubRendering;
      const before = probe.draws;
      app.renderFrame();
      return { draws: probe.draws - before, jed: app.jed, elapsed: app.elapsed, scene: app.renderer.frameState.jed,
        pending: app.requestedJed, count: app.asteroidsDiscovered,
        hud: document.getElementById('orrery-date').textContent, samples: probe.samples,
        originalJed: probe.jed, originalElapsed: probe.elapsed, originalCount: probe.count, originalDate: probe.date };
    });
    assert(state.draws > 0, `${label} repaints the committed scene during deferred input`);
    assert.equal(state.jed, state.originalJed);
    assert.equal(state.scene, state.originalJed);
    assert.equal(state.elapsed, state.originalElapsed);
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
        const app = window.catalogTest.app;
        window.scrubRendering.samples = 0;
        window.scrubOpeningPrevious = { ...app.renderer.frameState, date: document.getElementById('orrery-date').textContent };
        app.jed = app.jed + 7; // Opening can interrupt a direct seek before draw.
        window.scrubOpening = app.loadCatalog(null, { latest: url });
      }, url);
      await request;
      const interrupted = await page.evaluate(() => {
        const app = window.catalogTest.app, previous = window.scrubOpeningPrevious;
        app.renderFrame();
        return { previous, jed: app.jed, scene: app.renderer.frameState.jed, elapsed: app.elapsed,
          count: app.asteroidsDiscovered, date: document.getElementById('orrery-date').textContent,
          target: app.pendingSeek?.target, samples: window.scrubRendering.samples };
      });
      assert.equal(interrupted.jed, interrupted.previous.jed);
      assert.equal(interrupted.scene, interrupted.previous.jed);
      assert.equal(interrupted.elapsed, interrupted.previous.elapsed);
      assert.equal(interrupted.count, interrupted.previous.count);
      assert.equal(interrupted.date, interrupted.previous.date);
      assert.equal(interrupted.target, interrupted.previous.jed + 7, 'Undrawn direct seek stays pending during catalogue opening');
      assert.equal(interrupted.samples, 0);
      const result = await page.evaluate(() => {
        const app = window.catalogTest.app, jed = app.jed, acquisition = app.cometAcquisition;
        const previous = { acquire: app.acquireComets, current: acquisition.current, shown: app._cometsShown };
        let acquisitions = 0;
        try {
          app._cometsShown = true; acquisition.current = { getObject() {} };
          app.acquireComets = () => { acquisitions++; };
          app.seekJed(jed + 20, { scrub: true });
          app.renderFrame();
          return { jed, drawnJed: app.renderer.frameState.jed, currentJed: app.jed,
            requested: app.pendingSeek?.target, samples: window.scrubRendering.samples, acquisitions };
        } finally {
          app.acquireComets = previous.acquire; acquisition.current = previous.current; app._cometsShown = previous.shown;
        }
      });
      assert.equal(result.drawnJed, result.jed);
      assert.equal(result.currentJed, result.jed);
      assert.equal(result.requested, result.jed + 20);
      assert.equal(result.samples, 0, 'Bundled scene receipts during catalogue opening do not time the pending target');
      assert.equal(result.acquisitions, 0, 'A retained-scene receipt cannot acquire comets for an uncommitted seek');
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
