import { test } from 'node:test';
import assert from 'node:assert/strict';
import CatalogLoader, { LOOKAHEAD_SECONDS, MIN_LOOKAHEAD_CHUNKS } from '../src/unified/catalog/CatalogLoader.js';

// Chunk shape of the live catalogue: fixed row counts, so date spans shrink from
// decades to weeks. Dates are Julian days; 2451545 is 2000-01-01.
const J2000 = 2451545;
// A zero span continues the previous chunk's last date: a discovery-date tie
// crossing the chunk boundary, as the producer contract allows.
function makeSource(spans, rows = 100) {
  const chunks = []; let start = 0, date = J2000 - 365 * 30;
  for (const span of spans) {
    if (span === 0) date = chunks.at(-1).last_disc;
    chunks.push({ start, end: start + rows, first_disc: date, last_disc: date + span, url: `c${chunks.length}.json` });
    start += rows; date += span + 1;
  }
  const total = start;
  return { closed: false, mode: 'indexed', sourceId: 's', info: { catalog_id: 'c', counts: { discovery_export: total }, chunks },
    countThrough(jd) { for (const c of chunks) { if (jd < c.first_disc) return c.start; if (jd <= c.last_disc) return c.start + Math.ceil(rows * (jd - c.first_disc + 1) / (c.last_disc - c.first_disc + 1)); } return total; },
    read() { return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }; }, close() { this.closed = true; } };
}
const spans = [365 * 20, 365 * 5, 365, 120, 60, 30, 30, 30, 30, 30, 30, 30, 365 * 10];
function playing(source, date, daysPerSecond) {
  const loader = new CatalogLoader({ activate() {}, commit() {}, changed() {} });
  loader.activate(source, date);
  loader.request?.controller.abort(); loader.request = null;
  loader.initialRendered = true;
  loader.demand(date, { playing: true, hidden: false, daysPerSecond });
  return loader;
}
const chunkOf = (source, end) => source.info.chunks.findIndex(c => c.end === end) + 1;

test('paused or hidden playback reads only the required chunks', () => {
  const source = makeSource(spans);
  const date = source.info.chunks[1].first_disc + 10;
  const loader = playing(source, date, 480);
  loader.demand(date, { playing: false });
  assert.equal(chunkOf(source, loader.targetEnd()), 2);
  loader.demand(date, { playing: true, hidden: true });
  assert.equal(chunkOf(source, loader.targetEnd()), 2);
});

test('slow years keep the minimum chunk lookahead', () => {
  const source = makeSource(spans);
  const loader = playing(source, source.info.chunks[0].first_disc + 100, 90);
  assert.equal(chunkOf(source, loader.targetEnd()), 1 + MIN_LOOKAHEAD_CHUNKS);
});

test('fast playback through dense years covers LOOKAHEAD_SECONDS of simulated time', () => {
  const source = makeSource(spans);
  const date = source.info.chunks[4].first_disc;
  const loader = playing(source, date, 180 / LOOKAHEAD_SECONDS);
  const horizon = date + 180;
  const covered = source.info.chunks.filter(c => c.first_disc <= horizon).length;
  assert(covered > 5 + MIN_LOOKAHEAD_CHUNKS, 'fixture exercises the time-based branch');
  assert.equal(chunkOf(source, loader.targetEnd()), covered);
  loader.demand(date, { daysPerSecond: 90 / LOOKAHEAD_SECONDS });
  assert.equal(chunkOf(source, loader.targetEnd()), 5 + MIN_LOOKAHEAD_CHUNKS, 'lower speed shrinks the target');
  loader.demand(date, { daysPerSecond: -4800 });
  assert.equal(chunkOf(source, loader.targetEnd()), 5 + MIN_LOOKAHEAD_CHUNKS, 'reverse playback needs no forward horizon');
});

test('a discovery-date tie crossing chunks at the horizon includes every tied chunk', () => {
  // Chunk 4 ends exactly at the horizon; chunks 5 to 8 all start on that same
  // date, beyond the minimum-chunk floor of 5 + MIN_LOOKAHEAD_CHUNKS.
  const source = makeSource([365 * 20, 365 * 5, 365, 120, 180, 0, 0, 0, 0, 30, 30, 30, 365 * 10]);
  const date = source.info.chunks[4].first_disc;
  const loader = playing(source, date, 180 / LOOKAHEAD_SECONDS);
  const horizon = date + 180;
  assert.equal(source.info.chunks[4].last_disc, horizon);
  assert.equal(source.info.chunks[8].first_disc, horizon);
  assert(source.info.chunks[9].first_disc > horizon);
  assert.equal(chunkOf(source, loader.targetEnd()), 9);
  assert(loader.targetEnd() >= source.countThrough(horizon), 'every discovery at or before the horizon is targeted');
});

test('lookahead is capped at the catalogue end and speed must be finite', () => {
  const source = makeSource(spans);
  const last = source.info.chunks.at(-1);
  const loader = playing(source, last.first_disc + 1, 1e6);
  assert.equal(loader.targetEnd(), source.info.counts.discovery_export);
  assert.throws(() => loader.demand(last.first_disc, { daysPerSecond: NaN }), /playback speed/);
});

test('deferred scrub demand retargets without starting reads or reviving failed attempts', () => {
  const source = makeSource([10, 10, 0, 10]);
  const first = source.info.chunks[0], last = source.info.chunks.at(-1);
  let reads = 0;
  const read = source.read;
  source.read = (...args) => { reads++; return read(...args); };
  const loader = new CatalogLoader({ activate() {}, commit() {}, changed() {} });
  loader.activate(source, first.first_disc - 1);
  for (const date of [last.last_disc, first.last_disc, last.first_disc]) {
    loader.demand(date, { playing: false, defer: true, retryOnAdvance: false });
    loader.pump();
  }
  assert.equal(reads, 0, 'Passing over cold dates cannot start a read');
  loader.demand(last.last_disc, { playing: false, retryOnAdvance: false });
  assert.equal(reads, 1);
  const request = loader.request;
  loader.demand(first.last_disc, { defer: true });
  assert.equal(request.controller.signal.aborted, false, 'Retain useful in-flight prefix work');
  loader.accept({ type: 'batch', sourceId: 's', catalogId: 'c', start: 0, end: first.end }, loader.generation);
  assert.equal(request.controller.signal.aborted, true, 'Stop surplus work once the latest prefix is satisfied');
  assert.equal(loader.accept({ type: 'batch', sourceId: 's', catalogId: 'c', start: 0, end: first.end }, loader.generation), false);
  loader.request = null;
  loader.error = new Error('offline'); loader.errorKind = 'read'; loader.failedRequiredCount = first.end;
  loader.demand(last.last_disc, { defer: false, retryOnAdvance: false });
  assert.equal(reads, 1, 'Preview targets cannot reset an exhausted retry budget');
  loader.demand(last.last_disc);
  assert.equal(reads, 2, 'Final release can make one fresh bounded attempt');
  assert.equal(loader.accept({ type: 'batch', sourceId: 's', catalogId: 'c', start: first.end, end: last.end }, loader.generation - 1), false);
  loader.dispose();
});

test('a deferred visibility recovery retries a failed read once when demand resumes', async () => {
  let reads = 0;
  const failingSource = () => {
    const source = makeSource([10]);
    source.read = async function* () { reads++; throw new Error('offline'); };
    return source;
  };
  const source = failingSource(), date = source.info.chunks[0].last_disc;
  const loader = new CatalogLoader({ activate() {}, commit() {}, changed() {}, retryDelays: [] });
  loader.activate(source, date);
  await loader.request.done;
  assert.equal(reads, 1);
  loader.demand(date, { hidden: true });
  loader.demand(date, { hidden: false, defer: true, retryOnAdvance: false });
  loader.demand(date, { defer: true, retryOnAdvance: false });
  assert.equal(reads, 1, 'Recovery must wait for deferred work to be allowed');
  loader.demand(date, { defer: false, retryOnAdvance: false });
  assert.equal(reads, 2, 'Returning to the screen survives a deferred demand');
  await loader.request.done;
  loader.demand(date, { defer: false, retryOnAdvance: false });
  loader.demand(date, { defer: true, retryOnAdvance: false });
  loader.demand(date, { defer: false, retryOnAdvance: false });
  assert.equal(reads, 2, 'One recovery signal cannot repeatedly revive exhausted reads');

  loader.demand(date, { hidden: true });
  loader.demand(date, { hidden: false, defer: true });
  loader.activate(failingSource(), date);
  await loader.request.done;
  loader.demand(date, { defer: false, retryOnAdvance: false });
  assert.equal(reads, 3, 'Replacing a source discards old deferred recovery signals');
  loader.dispose();
});
