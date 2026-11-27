import { formatIsoDay } from "../../js/utils.js";
import { currentJed } from "../present.js";

const day = jed => Math.floor(jed - 0.5) + 0.5;
const navigationKey = key => /^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/.test(key);

// One replaceable intent, never a queue of dates. The App owns the draw receipt;
// this controller only decides when the latest intent may start expensive work.
export default class TimeScrubber {
  constructor(app) {
    this.app = app;
    this.input = document.getElementById("orrery-scrubber");
    this.row = document.getElementById("orrery-scrubber-row");
    this.label = document.getElementById("orrery-scrubber-target");
    this.interval = 32;
    this.lastRender = -Infinity;
    this.active = false;
    if (!this.input) return;
    this.input.addEventListener("pointerdown", this.onPointerDown);
    this.input.addEventListener("input", this.onInput);
    this.input.addEventListener("change", this.onChange);
    this.input.addEventListener("keydown", this.onKeyDown);
    this.input.addEventListener("keyup", this.onKeyUp);
    this.input.addEventListener("blur", this.onFinish);
    document.addEventListener("pointerup", this.onPointerEnd);
    document.addEventListener("pointercancel", this.onPointerEnd);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("blur", this.onFinish);
    this.update(false);
  }

  begin() {
    if (this.active || this.destroyed) return;
    this.active = true;
    this.target = this.app.requestedJed ?? this.app.jed;
    this.app.jedDelta = 0;
  }

  onPointerDown = event => {
    if (event.button !== 0 || this.pointerId != null) return;
    this.pointerId = event.pointerId;
    this.begin();
  };
  onPointerEnd = event => {
    if (event.pointerId !== this.pointerId) return;
    this.pointerId = null;
    this.finish();
  };
  onKeyDown = event => {
    if (navigationKey(event.key)) { this.keyHeld = true; this.begin(); }
  };
  onKeyUp = event => {
    if (navigationKey(event.key)) { this.keyHeld = false; this.finish(); }
  };
  onChange = () => { if (this.pointerId == null && !this.keyHeld) this.finish(); };
  onFinish = () => this.finish();
  onVisibility = () => { if (document.hidden) this.finish(); };

  onInput = () => {
    this.begin();
    this.target = Number(this.input.value);
    const cached = !this.app.catalogOpening && !this.app.pendingBundled
      && (!this.app.catalogLoader?.source || this.app.catalogLoader.sceneComplete(this.target));
    // Once a frame is due, replace its date without postponing it again. Input
    // can arrive between our timer and rAF; re-deferring there starves previews.
    if (!cached) this.previewDue = false;
    this.app.seekJed(this.target, { scrub: true, defer: !this.previewDue, share: false });
    this.update(true);
    if (this.previewDue) return;
    // Cached movement gets periodic previews. Cold movement must settle briefly
    // before starting a prefix download. Reversing into cache doesn't wait on it.
    if (cached && this.timer != null && this.cachedTimer) return;
    clearTimeout(this.timer);
    this.cachedTimer = cached;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.active || this.destroyed) return;
      this.previewDue = true;
      this.app.seekJed(this.target, { scrub: true, share: false });
    }, cached ? Math.max(0, this.interval - (performance.now() - this.lastRender)) : 160);
  };

  didRender(milliseconds) {
    this.previewDue = false;
    this.lastRender = performance.now();
    // Leave time for input/paint between costly frames; recover gradually when
    // seeks become cheaper. This measures CPU submission, not GPU completion.
    this.interval = Math.min(250, Math.max(16, milliseconds * 2, this.interval * 0.8));
  }

  finish() {
    if (!this.active || this.destroyed) return;
    const target = this.target;
    this.cancel();
    this.app.seekJed(target, { scrub: true });
    // A preview may already have committed this exact date. Still request the
    // final frame so deferred comet-window acquisition can follow the release.
    this.app.requestRender();
    this.update(true);
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = null;
    this.active = false;
    this.pointerId = null;
    this.keyHeld = false;
    this.previewDue = false;
    // seekJed owns scrubDeferred: clearing it here would lose the final flush.
  }

  update(ready) {
    if (!this.input || this.destroyed) return;
    if (this.row.hidden === ready) this.row.hidden = !ready;
    const target = this.active ? this.target : this.app.requestedJed ?? this.app.jed;
    if (!this.active) {
      const values = {
        min: Math.min(day(this.app.startJed), day(target)),
        max: Math.max(day(currentJed()), day(this.app.startJed), day(target)),
        value: day(target),
      };
      for (const [key, value] of Object.entries(values)) {
        if (this.input[key] !== String(value)) this.input[key] = value;
      }
    }
    const date = formatIsoDay(target);
    if (this.valueText !== date) {
      this.input.setAttribute("aria-valuetext", `${date} UTC`);
      this.valueText = date;
    }
    const pending = day(target) !== day(this.app.jed);
    const label = this.active || pending ? `Go to ${date}` : "";
    if (this.label.textContent !== label) this.label.textContent = label;
  }

  destroy() {
    this.cancel();
    this.destroyed = true;
    if (!this.input) return;
    this.input.removeEventListener("pointerdown", this.onPointerDown);
    this.input.removeEventListener("input", this.onInput);
    this.input.removeEventListener("change", this.onChange);
    this.input.removeEventListener("keydown", this.onKeyDown);
    this.input.removeEventListener("keyup", this.onKeyUp);
    this.input.removeEventListener("blur", this.onFinish);
    document.removeEventListener("pointerup", this.onPointerEnd);
    document.removeEventListener("pointercancel", this.onPointerEnd);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("blur", this.onFinish);
    this.row.hidden = true;
  }
}
