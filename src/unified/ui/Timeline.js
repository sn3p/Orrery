import { formatIsoDay, parseIsoDay, toJED } from "../../js/utils.js";
import { historyEvents } from "../comets/history.js";
import { currentJed } from "../present.js";
import TimeScrubber from "./TimeScrubber.js";

const interactive = target => target?.closest?.("button, a, input, select, textarea, dialog, [contenteditable='true']");

export default class Timeline {
  constructor(app) {
    this.app = app;
    this.playButton = document.getElementById("orrery-playback");
    this.playIndicator = document.getElementById("orrery-playback-indicator");
    this.date = document.getElementById("orrery-date");
    this.dialog = document.getElementById("orrery-date-dialog");
    this.title = document.getElementById("orrery-date-title");
    this.form = document.getElementById("orrery-date-form");
    this.input = document.getElementById("orrery-date-input");
    this.error = document.getElementById("orrery-date-error");
    this.help = document.getElementById("orrery-date-help");
    this.today = document.getElementById("orrery-date-today");
    this.beginning = document.getElementById("orrery-date-beginning");
    this.cancel = document.getElementById("orrery-date-cancel");
    this.resumeSpeed = app.jedDelta || 1.5;
    this.enabled = !!(this.playButton && this.playIndicator && this.date?.matches("button")
      && this.dialog && typeof this.dialog.showModal === "function" && this.title && this.form && this.input
      && this.error && this.today && this.beginning && this.cancel);
    if (!this.enabled) return;
    this.scrubber = new TimeScrubber(app);
    this.beginning.textContent = formatIsoDay(app.startJed);
    this.playButton.addEventListener("click", this.onTogglePlayback);
    this.date.addEventListener("click", this.onOpenDate);
    this.form.addEventListener("submit", this.onSubmitDate);
    this.today.addEventListener("click", this.onToday);
    this.beginning.addEventListener("click", this.onBeginning);
    this.cancel.addEventListener("click", this.onCancel);
    this.dialog.addEventListener("close", this.onDateClose);
    this.dialog.addEventListener("click", this.onBackdrop);
    document.addEventListener("keydown", this.onShortcut);
    this.updatePlayback(app.jedDelta);
    this.updatePresentCopy();
  }

  updatePresentCopy(enabled = this.app.holdAtPresent) {
    if (!this.enabled) return;
    const live = !!enabled;
    if (live === this.presentCopyLive) return;
    this.presentCopyLive = live;
    if (this.help) {
      this.help.textContent = live
        ? "A chosen date stays paused. Today keeps playing."
        : "Playback stays paused after jumping.";
    }
    this.today.title = live ? "Jump to the current time and keep playing" : "Jump to today";
    if (!live || typeof this.today.replaceChildren !== "function" || typeof document.createElement !== "function") {
      this.today.textContent = live ? "today (real time)" : "today";
      return;
    }
    const mark = document.createElement("span");
    mark.className = "orrery-realtime-mark";
    mark.textContent = "(real time)";
    this.today.replaceChildren("today ", mark);
  }

  updateCometHistory() {
    const details = document.getElementById("orrery-comet-history");
    if (!details) return;
    const selected = new Set(this.app.cometIds);
    const entries = this.app.cometsShown ? (this.app.cometCatalogue ?? [])
      .filter(entry => selected.has(entry.id) && entry.discovery?.events) : [];
    const key = entries.map(entry => entry.id).join('|');
    if (this.historySource === this.app.cometSourceInfo && this.historyKey === key) return;
    this.historySource = this.app.cometSourceInfo; this.historyKey = key;
    details.hidden = !entries.length;
    if (!entries.length) details.open = false;
    const container = document.getElementById("orrery-comet-history-entries");
    container.replaceChildren();
    for (const entry of entries) {
      const heading = document.createElement("h2"); heading.textContent = entry.name;
      const list = document.createElement("ul");
      for (const event of historyEvents(entry, this.app.cometSourceInfo.sources)) {
        const item = document.createElement("li"); item.textContent = event.text + ' ';
        for (const citation of event.citations) {
          const link = document.createElement("a"); link.textContent = citation.label;
          link.href = citation.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
          item.append(link, ' ');
        }
        list.append(item);
      }
      container.append(heading, list);
    }
  }

  updatePlayback(speed) {
    if (!this.enabled) return;
    if (speed !== 0) this.resumeSpeed = speed;
    const paused = speed === 0;
    this.playIndicator.textContent = paused ? "[⏵︎]" : "[⏸︎]";
    this.playButton.setAttribute("aria-label", paused
      ? (this.resumeSpeed < 0 ? "Resume reverse playback" : "Resume playback")
      : "Pause playback");
    this.playButton.title = `${this.playButton.getAttribute("aria-label")} (Space)`;
    this.playButton.dataset.state = paused ? "paused" : "playing";
  }

  togglePlayback() {
    if (this.app.jedDelta === 0) this.app.jedDelta = this.resumeSpeed || 1.5;
    else {
      this.resumeSpeed = this.app.jedDelta;
      this.app.jedDelta = 0;
    }
  }

  onTogglePlayback = () => { this.togglePlayback(); };

  onShortcut = event => {
    if (event.key !== " " || event.repeat || event.defaultPrevented
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || interactive(event.target) || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    this.togglePlayback();
  };

  open() {
    if (!this.enabled || this.destroyed || this.dialog.open) return false;
    this.scrubber.finish();
    this.updateCometHistory();
    this.error.textContent = "";
    this.input.value = formatIsoDay(this.app.jed);
    this.app.hold(true);
    this.dialog.showModal();
    this.dialog.scrollTop = 0;
    // Keep native date pickers closed until the user explicitly chooses the
    // field. In particular, focusing a date input opens a full-screen picker
    // on iOS and hides the rest of this dialog.
    this.updatePresentCopy();
    this.title.focus({ preventScroll: true });
    return true;
  }

  onOpenDate = () => { this.open(); };

  commitDate(value) {
    const date = parseIsoDay(value);
    if (!date) {
      this.error.textContent = "Enter a valid UTC date.";
      this.input.focus();
      return;
    }
    this.applyJed(toJED(date));
  }

  applyJed(jed) {
    this.resumeSpeed = this.app.jedDelta || this.resumeSpeed;
    this.app.jedDelta = 0;
    this.app.jed = jed;
    this.dialog.close("apply");
  }

  onSubmitDate = event => {
    event.preventDefault();
    this.commitDate(this.input.value);
  };

  onToday = () => {
    const now = currentJed();
    if (this.app.holdAtPresent) {
      const forward = this.app.jedDelta > 0 ? this.app.jedDelta
        : (this.resumeSpeed > 0 ? this.resumeSpeed : 1.5);
      if (this.app.jedDelta !== forward) this.app.jedDelta = forward;
      this.app.jed = now;
      this.dialog.close("apply");
      return;
    }
    this.applyJed(now);
  };
  onBeginning = () => { this.applyJed(this.app.startJed); };
  onCancel = () => { this.dialog.close("cancel"); };
  onBackdrop = event => { if (event.target === this.dialog) this.dialog.close("cancel"); };

  onDateClose = () => {
    this.app.hold(false);
    this.error.textContent = "";
    this.date.focus();
  };

  destroy() {
    if (!this.enabled || this.destroyed) return;
    this.destroyed = true;
    this.scrubber.destroy();
    this.playButton.removeEventListener("click", this.onTogglePlayback);
    this.date.removeEventListener("click", this.onOpenDate);
    this.form.removeEventListener("submit", this.onSubmitDate);
    this.today.removeEventListener("click", this.onToday);
    this.beginning.removeEventListener("click", this.onBeginning);
    this.cancel.removeEventListener("click", this.onCancel);
    this.dialog.removeEventListener("close", this.onDateClose);
    this.dialog.removeEventListener("click", this.onBackdrop);
    document.removeEventListener("keydown", this.onShortcut);
    if (this.dialog.open) this.dialog.close();
  }
}
