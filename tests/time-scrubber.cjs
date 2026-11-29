const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const START = 2451544.5, LATE = 2458847.5;

// Isolated request interception: no HTTP listener, personal profile or images.
async function run({ browser, name, output = '.context/time-scrubber', fixtureRoot, rendererIds = ['pixi', 'three'] }) {
  if (!fixtureRoot) {
    fixtureRoot = path.join(output, 'fixture');
    require('./fixture-builds.cjs').copyPrepared('catalog', fixtureRoot);
  }
  const root = path.resolve(fixtureRoot);
  const report = [];
  for (const renderer of rendererIds) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: true });
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && !/503/.test(message.text())) errors.push(message.text());
    });
    let release, block = true, fail = false;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://scrubber.test') return route.abort();
      const filename = path.resolve(root, '.' + url.pathname + (url.pathname.endsWith('/') ? 'index.html' : ''));
      if (!filename.startsWith(root + path.sep) || !fs.existsSync(filename)) return route.fulfill({ status: 404, body: '' });
      if (/chunks\/000002\.json$/.test(filename)) {
        requests.push(filename);
        if (fail) return route.fulfill({ status: 503, body: 'offline' });
        if (block) await gate;
      }
      await route.fulfill({ body: fs.readFileSync(filename), contentType: {
        '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
        '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
      }[path.extname(filename)] || 'application/octet-stream' }).catch(() => {});
    });
    try {
      await page.goto(`https://scrubber.test/catalog-indexed/?renderer=${renderer}`);
      await page.evaluate(() => window.catalogReady);
      await page.waitForFunction(() => window.catalogTest.app.catalogLoader.sceneComplete());
      const slider = page.getByRole('slider', { name: 'Simulation date (UTC)' });
      assert.equal(await slider.getAttribute('step'), '1');
      const input = value => page.evaluate(value => {
        const el = document.getElementById('orrery-scrubber');
        el.value = value; el.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
      const finish = () => slider.dispatchEvent('change');
      const settleVisual = () => page.waitForFunction(() => {
        const scrub = window.catalogTest.app.gui.timeline.scrubber;
        return scrub.visualFrame == null && scrub.geometry?.width === scrub.input.getBoundingClientRect().width;
      });
      const state = () => page.evaluate(() => {
        const app = window.catalogTest.app;
        return { jed: app.jed, scene: app.renderer.frameState.jed, count: app.asteroidsDiscovered,
          hud: document.getElementById('orrery-count').textContent, speed: app.jedDelta,
          pending: app.requestedJed, active: app.gui.timeline.scrubber.active };
      });
      // Repeated HUD updates within the same UTC day need no extra visual frame
      // or DOM mutations. Scene playback may redraw many times per slider step.
      const unchanged = await page.evaluate(async () => {
        const app = window.catalogTest.app, scrub = app.gui.timeline.scrubber;
        await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
        let frames = 0, mutations = 0;
        const visual = scrub.updateVisual;
        scrub.updateVisual = function() { frames++; return visual.call(this); };
        const observer = new MutationObserver(records => { mutations += records.length; });
        observer.observe(scrub.row, { subtree: true, attributes: true, childList: true, characterData: true });
        try {
          for (let i = 0; i < 10; i++) { app.updateGui(); await new Promise(requestAnimationFrame); }
          return { frames, mutations };
        } finally { observer.disconnect(); scrub.updateVisual = visual; }
      });
      assert.deepEqual(unchanged, { frames: 0, mutations: 0 }, 'Unchanged HUD leaves scrubber visuals idle');
      await page.evaluate(() => {
        const app = window.catalogTest.app;
        app._jedDelta = -1.5; app.gui.updatePlayback(-1.5);
        window.scrubFrames = [];
        const update = app.renderer.update.bind(app.renderer);
        app.renderer.update = (...args) => { window.scrubFrames.push(args[0].jed); return update(...args); };
      });
      // Hover only describes the pointer's date; it never seeks or downloads.
      const hoverBefore = await state(), hoverRequests = requests.length;
      const tip = page.locator('#orrery-scrubber-target');
      const hoverBounds = await slider.boundingBox();
      for (const x of [hoverBounds.x + 1, hoverBounds.x + hoverBounds.width / 2, hoverBounds.x + hoverBounds.width - 1]) {
        await page.mouse.move(500, 200);
        await settleVisual();
        await page.mouse.move(x, hoverBounds.y + 16);
        await page.waitForFunction(() => !document.getElementById('orrery-scrubber-target').hidden);
        await settleVisual();
        const tipBounds = await tip.boundingBox();
        assert(tipBounds.x >= 0 && tipBounds.x + tipBounds.width <= 1280, 'Edge tooltip stays in viewport');
        assert(tipBounds.y + tipBounds.height <= hoverBounds.y + 8, 'Hover tooltip sits above the timeline');
        assert.equal(await tip.evaluate(el => el.classList.contains('is-hover')), true);
        if (x === hoverBounds.x + hoverBounds.width / 2) {
          assert(Math.abs(tipBounds.x + tipBounds.width / 2 - x) <= 1, 'Tooltip is centered over the hover position');
        }
      }
      assert.equal((await state()).jed, hoverBefore.jed);
      assert.equal((await state()).speed, hoverBefore.speed);
      assert.equal(requests.length, hoverRequests);
      await page.mouse.move(500, 200);
      await page.waitForFunction(() => document.getElementById('orrery-scrubber-target').hidden);
      const initialURL = page.url();
      // Both inputs belong to one rapid gesture. Automation round-trips and
      // assertions between them can exceed the 160ms cold-load debounce on CI.
      const rapid = await page.evaluate(({ late, start }) => {
        const el = document.getElementById('orrery-scrubber');
        el.value = late; el.dispatchEvent(new Event('input', { bubbles: true }));
        const result = { speed: window.catalogTest.app.jedDelta, date: el.getAttribute('aria-valuetext') };
        el.value = start + 1; el.dispatchEvent(new Event('input', { bubbles: true }));
        return result;
      }, { late: LATE, start: START });
      assert.deepEqual(rapid, { speed: 0, date: '2019-12-30 UTC' });
      await page.waitForFunction(start => window.catalogTest.app.jed === start + 1, START);
      assert.equal(requests.length, 0, 'Passing over an uncached date does not download it');
      assert.equal(page.url(), initialURL, 'Previews do not write the share URL');
      assert.equal((await state()).scene, START + 1);
      const releasedSpeed = await page.evaluate(() => {
        const app = window.catalogTest.app;
        document.getElementById('orrery-scrubber').dispatchEvent(new Event('change', { bubbles: true }));
        const speed = app.jedDelta;
        app.jedDelta = 0; // Freeze in this task, before playback can advance.
        return speed;
      });
      assert.equal(releasedSpeed, -1.5, 'Release resumes the original reverse speed');
      assert.equal(new URL(page.url()).searchParams.get('date'), '2000-01-02');
      assert.equal(await page.locator('#orrery-playback').getAttribute('aria-label'), 'Resume reverse playback');

      // The due frame must survive new input arriving between timer and rAF.
      await page.evaluate(start => {
        const app = window.catalogTest.app;
        // Stop automatic drawing before dispatching input in the same task.
        // Otherwise a frame can consume previewDue between Playwright calls.
        app.autoRender = false; app.cancelRender();
        const el = document.getElementById('orrery-scrubber');
        el.value = start + 2; el.dispatchEvent(new Event('input', { bubbles: true }));
      }, START);
      try {
        await page.waitForFunction(() => window.catalogTest.app.gui.timeline.scrubber.previewDue);
        await page.evaluate(start => {
          const app = window.catalogTest.app;
          const el = document.getElementById('orrery-scrubber');
          el.value = start + 3; el.dispatchEvent(new Event('input', { bubbles: true }));
          app.renderFrame();
          if (app.jed !== start + 3 || app.renderer.frameState.jed !== start + 3) {
            throw Error('New input starved a due preview');
          }
        }, START);
      } finally {
        await page.evaluate(() => { window.catalogTest.app.autoRender = true; });
      }
      await finish();

      // An exhausted cold request keeps the complete frame and never retries
      // merely because the pointer advances. Returning to cache stays usable.
      fail = true;
      await page.evaluate(() => { window.catalogTest.app.catalogLoader.retryDelays = []; });
      const failedBefore = await state();
      await input(LATE);
      await page.waitForFunction(() => !!window.catalogTest.app.catalogLoader.error);
      assert.equal((await state()).jed, failedBefore.jed);
      assert.equal((await state()).hud, failedBefore.hud);
      await page.evaluate(() => { const app = window.catalogTest.app; app.colorizeGroups = true; app.updateGui(); });
      for (const width of [861, 900, 1000]) {
        await page.setViewportSize({ width, height: 600 });
        assert((await slider.boundingBox()).width >= 200, `Error feedback must not squeeze the slider at ${width}px`);
        const boxes = await page.evaluate(() => ['.orrery-readouts', '.orrery-status', '.orrery-identity'].map(selector => {
          const el = document.querySelector(selector), r = el.getBoundingClientRect();
          return { x: r.x, right: r.right, width: r.width, scroll: el.scrollWidth, client: el.clientWidth };
        }));
        assert(boxes[0].right <= boxes[1].x && boxes[1].right <= boxes[2].x, 'Legend/error/identity must not overlap');
        assert(boxes[1].scroll <= boxes[1].client, 'Status detail wraps inside its column');
      }
      await page.setViewportSize({ width: 1280, height: 800 });
      const failedRequests = requests.length;
      await input(LATE + 1);
      await page.waitForFunction(() => window.catalogTest.app.gui.timeline.scrubber.previewDue);
      assert.equal(requests.length, failedRequests, 'Moving previews cannot revive exhausted reads');
      await input(START); await finish();
      await page.waitForFunction(start => window.catalogTest.app.jed === start, START);
      fail = false;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));

      // Slow cold load: old scene and count survive; cached reversal wins even
      // when the abandoned request completes later.
      const before = await state();
      const coldRequest = page.waitForRequest(/chunks\/000002\.json$/);
      await page.evaluate(late => {
        const app = window.catalogTest.app, el = document.getElementById('orrery-scrubber');
        app.jedDelta = 1.5;
        el.value = late; el.dispatchEvent(new Event('input', { bubbles: true }));
      }, LATE);
      await coldRequest;
      await page.evaluate(() => { window.scrubAbandoned = window.catalogTest.app.catalogLoader.request.done; });
      assert.equal((await state()).jed, before.jed);
      assert.equal((await state()).scene, before.scene);
      assert.equal((await state()).hud, before.hud);
      assert.match(await page.locator('#orrery-status').textContent(), /Buffering/);
      await finish();
      assert.equal((await state()).speed, 1.5, 'Cold release restores playback intent');
      await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
      assert.equal((await state()).jed, before.jed, 'Resuming cannot advance the retained date while loading');
      assert.equal((await state()).scene, before.scene);
      assert.equal((await state()).hud, before.hud);
      await page.evaluate(() => { window.catalogTest.app.jedDelta = 0; });
      await input(START);
      await finish();
      await page.waitForFunction(start => window.catalogTest.app.jed === start, START);
      release(); block = false;
      await page.evaluate(() => window.scrubAbandoned);
      assert.equal((await state()).jed, START);
      assert.equal((await state()).count, 4);
      await input(LATE); await finish();
      await page.waitForFunction(late => window.catalogTest.app.jed === late, LATE);
      assert.equal((await state()).count, 6);
      assert.equal((await state()).scene, LATE);
      assert.equal((await state()).hud, '6');

      // Native keyboard (including global Space exclusion) and pointer paths.
      await slider.focus();
      await page.keyboard.press('Home');
      await page.waitForFunction(start => window.catalogTest.app.jed === start, START);
      assert.equal(await tip.isVisible(), true, 'Keyboard focus exposes requested date');
      assert.equal(await slider.evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(start => window.catalogTest.app.jed === start + 1, START);
      await page.keyboard.press('Space');
      assert.equal((await state()).speed, 0);
      const bounds = await slider.boundingBox();
      await page.mouse.move(bounds.x + 20, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width - 20, bounds.y + bounds.height / 2, { steps: 20 });
      await page.mouse.up();
      assert.equal((await state()).active, false);
      assert.equal((await state()).speed, 0);
      await page.waitForFunction(() => !window.catalogTest.app.pendingSeek);
      await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      assert.equal((await state()).active, false);
      assert.equal((await state()).speed, 0);

      // Exercise the exact touch-event boundary: cancelled intent, continued
      // input, pointerup without change. Native track taps do not emit input in
      // every engine, so they cannot reliably set up this regression. Native
      // keyboard, mouse and touch activation remain covered above.
      await page.waitForFunction(() => !window.catalogTest.app.pendingSeek);
      await page.evaluate(start => {
        const app = window.catalogTest.app, el = document.getElementById('orrery-scrubber');
        app.jed = start;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, pointerType: 'touch' }));
        el.value = start + 1;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        app.jed = start; // External seek cancels intent while the pointer is held.
        el.value = start + 10;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7, pointerType: 'touch' }));
        if (app.gui.timeline.scrubber.active) throw Error('Continued touch did not settle on pointerup');
      }, START);
      await page.waitForFunction(start => window.catalogTest.app.jed === start + 10, START);
      assert.equal((await state()).active, false, 'Continued touch settles on release after cancellation');
      assert.equal(new URL(page.url()).searchParams.get('date'), '2000-01-11');

      // Dialog supersedes a queued gesture and expands navigation bounds.
      await input(START + 10);
      await page.evaluate(() => { window.catalogTest.app.jed = 2415020.5; });
      await page.waitForFunction(() => window.catalogTest.app.jed === 2415020.5 && !window.catalogTest.app.pendingSeek);
      await page.waitForTimeout(200);
      assert.equal(Number(await slider.getAttribute('min')), 2415020.5);
      await page.locator('#orrery-date').click();
      await page.getByLabel('UTC date', { exact: true }).fill('1980-01-01');
      await page.locator('#orrery-date-form button[type=submit]').click();
      await page.waitForFunction(() => window.catalogTest.app.jed === 2444239.5);

      for (const viewport of [{ width: 320, height: 240 }, { width: 320, height: 568 }, { width: 375, height: 667 }, { width: 768, height: 400 }, { width: 1280, height: 800 }]) {
        await page.setViewportSize(viewport);
        await input(START + 10);
        await settleVisual();
        const layout = await page.evaluate(() => {
          const box = id => {
            const r = document.querySelector(id).getBoundingClientRect();
            return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
          };
          return { width: innerWidth, height: innerHeight, scroll: document.documentElement.scrollWidth,
            slider: box('#orrery-scrubber'), label: box('#orrery-scrubber-target'), readouts: box('.orrery-readouts') };
        });
        assert.equal(layout.scroll, layout.width, 'No horizontal overflow');
        assert(layout.slider.height >= 32 && layout.slider.width > 200);
        for (const box of [layout.slider, layout.label, layout.readouts]) assert(box.x >= 0 && box.right <= layout.width && box.y >= 0 && box.bottom <= layout.height);
        assert(layout.readouts.bottom <= layout.slider.y, 'Timeline sits below controls');
        assert(layout.label.bottom <= layout.slider.y + 8, 'Active tooltip sits above the timeline');
        assert.equal(layout.slider.width, layout.width - 16, 'Timeline spans the footer');
        assert.equal(layout.slider.bottom, layout.height, 'Hit area reaches the bottom edge');
        await finish();
      }
      await page.waitForFunction(() => !window.catalogTest.app.pendingSeek);
      await page.evaluate(() => { window.catalogTest.app.colorizeGroups = true; window.catalogTest.app.updateGui(); });
      const legendLayout = await page.evaluate(() => {
        const legend = document.getElementById('orrery-swatches').getBoundingClientRect();
        const date = document.getElementById('orrery-date').getBoundingClientRect();
        return { legend: legend.y + legend.height / 2, date: date.y + date.height / 2 };
      });
      assert(Math.abs(legendLayout.legend - legendLayout.date) <= 2, 'Desktop legend stays on the readout line');
      await input(START + 20);
      await page.evaluate(async () => {
        const app = window.catalogTest.app;
        await app.switchRenderer(app.rendererId === 'pixi' ? 'three' : 'pixi');
        if (app.gui.timeline.scrubber.active || app.gui.timeline.scrubber.timer != null) throw Error('Renderer switch left a gesture active');
      });
      await page.waitForFunction(start => window.catalogTest.app.jed === start + 20, START);
      await page.evaluate(async renderer => { await window.catalogTest.app.switchRenderer(renderer); }, renderer);

      // Bundled callers share the same transactional boundary, including when
      // several new inputs replace an already due frame and a draw is skipped.
      const rows = JSON.parse(fs.readFileSync('tests/fixtures/consumer-v1/ties/full/catalog.json'));
      await page.evaluate(rows => {
        const app = window.catalogTest.app;
        app.setAsteroids(rows); app.autoRender = false; app.cancelRender();
      }, rows);
      const bundledBefore = await state();
      await input(START + 30);
      await page.waitForFunction(() => window.catalogTest.app.gui.timeline.scrubber.previewDue);
      await input(START + 31); await input(START + 32);
      assert.equal((await state()).jed, bundledBefore.jed, 'Queued bundled dates must not reach the HUD before drawing');
      await page.evaluate(() => {
        const app = window.catalogTest.app, render = app.renderer.render;
        app.renderer.render = () => null;
        app.renderFrame();
        app.renderer.render = render;
      });
      assert.equal((await state()).jed, bundledBefore.jed, 'Skipped draw restores the committed date');
      assert.equal((await state()).scene, bundledBefore.scene);
      await page.evaluate(() => window.catalogTest.app.renderFrame());
      assert.equal((await state()).jed, START + 32);
      await finish();

      await require('./time-scrubber-rendering.cjs').run(page);

      // Manual frames make playback restoration assertions independent of CPU
      // and automation speed. Exercise real DOM handlers and App setters.
      await page.evaluate(start => {
        const app = window.catalogTest.app, el = document.getElementById('orrery-scrubber');
        const scrub = app.gui.timeline.scrubber;
        const input = () => { el.value = start + 20; el.dispatchEvent(new Event('input', { bubbles: true })); };
        const pointer = type => el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 19, pointerType: 'touch' }));
        const key = type => el.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: 'ArrowRight' }));
        for (const speed of [0, 1.5, -2]) {
          for (const mode of ['pointer', 'keyboard', 'change']) {
            app.jedDelta = speed;
            if (mode === 'pointer') pointer('pointerdown');
            if (mode === 'keyboard') key('keydown');
            input(); input();
            if (app.jedDelta !== 0) throw Error('Scrubbing did not pause');
            if (mode === 'pointer') pointer('pointerup');
            else if (mode === 'keyboard') key('keyup');
            else el.dispatchEvent(new Event('change', { bubbles: true }));
            if (app.jedDelta !== speed || scrub.active) throw Error(`${mode} did not restore ${speed}`);
            app.renderFrame();
          }
        }
        for (const ending of ['pointercancel', 'blur', 'external', 'speed']) {
          app.jedDelta = 2;
          pointer('pointerdown'); input();
          if (ending === 'pointercancel') pointer('pointercancel');
          if (ending === 'blur') window.dispatchEvent(new Event('blur'));
          if (ending === 'external') { app.jed = start; pointer('pointerup'); }
          if (ending === 'speed') { app.jedDelta = -3; pointer('pointerup'); }
          if (app.jedDelta !== (ending === 'speed' ? -3 : 0)) throw Error(`Stale resume after ${ending}`);
          if (scrub.active) throw Error(`Gesture left active after ${ending}`);
          app.renderFrame();
        }
        app.jedDelta = 0;
      }, START);

      // Native keyboard release restores playback too, without relying on
      // wall time to observe the release before the next simulation frame.
      await slider.focus();
      await page.evaluate(() => { window.catalogTest.app.jedDelta = -2; });
      await page.keyboard.down('ArrowRight');
      assert.equal((await state()).speed, 0);
      await page.keyboard.up('ArrowRight');
      assert.equal((await state()).speed, -2);
      await page.evaluate(() => { window.catalogTest.app.jedDelta = 0; });

      // A paused scrub preserves the real-time preference without resuming.
      await page.evaluate(() => {
        const app = window.catalogTest.app;
        app.holdAtPresent = true;
        const el = document.getElementById('orrery-scrubber');
        el.value = el.max;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        app.renderFrame();
        if (!app.holdAtPresent || app.jedDelta !== 0) throw Error('Scrub changed real-time preference or resumed');
        app.jedDelta = 1.5;
        el.value = el.max;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        app.renderFrame();
        if (!app.holdAtPresent || app.jedDelta !== 1.5) throw Error('Playing scrub lost real-time preference or speed');
        app.jedDelta = 0;
      });
      await input(START + 35);
      await page.evaluate(() => {
        const app = window.catalogTest.app;
        window.dispatchEvent(new Event('blur'));
        if (app.gui.timeline.scrubber.active || app.scrubDeferred) throw Error('Window blur left stale preview intent');
        app.renderFrame();
      });
      assert.equal((await state()).jed, START + 35);
      assert.deepEqual(errors, []);
      report.push({ renderer, status: 'passed', coldRequests: requests.length,
        previewFrames: await page.evaluate(() => window.scrubFrames.length) });
      await input(START + 40);
      await page.evaluate(() => window.catalogTest.app.destroy());
      await page.waitForTimeout(200);
      assert.equal(await page.locator('#orrery-scrubber-row').isHidden(), true);
    } finally { release(); await page.close(); }
  }
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, `${name}-${rendererIds.join("-")}-scrubber.json`), JSON.stringify(report, null, 2));
  return report;
}
module.exports = { run };
