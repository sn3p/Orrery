import test from 'node:test';
import assert from 'node:assert/strict';
import Acquisition from '../src/unified/comets/Acquisition.js';
import {searchComets} from '../src/unified/comets/search.js';
import {cataloguePresentation,validCometIds,pathStrips,positionAt} from '../src/unified/comets/model.js';
import {assessmentState,assessmentMessage,catalogueCoverage,catalogueHasCoverage,CometFeedbackCache} from '../src/unified/comets/feedback.js';
const coverage=[{start:100,end:102,end_inclusive:false},{start:102,end:103,end_inclusive:true},{start:110,end:112,end_inclusive:true}];
const entry={id:'c1000076',designation:'1995 O1',name:'Example',aliases:['Étoile','星'],coverage,assessment:{state:'available',scope:[]},trajectory:{}};
test('opaque identity, Unicode aliases, punctuation and missing selections',()=>{
  const rows=cataloguePresentation([entry]);assert(Number.isFinite(rows[0].color));
  for(const query of [entry.id,'1995O1','etoile','星'])assert.equal(searchComets(rows,query)[0].id,entry.id);
  assert.deepEqual(searchComets(rows,'!!!'),[]);assert.equal(searchComets(rows,' ').length,1);
  assert(validCometIds(['missing-id',entry.id]));assert(!validCometIds(['bad id']));assert(!validCometIds(['constructor']));
  assert(!validCometIds(['missing-id'],rows));
});
test('coverage gaps and scoped assessments stay distinct and invalidate feedback',()=>{
  assert.deepEqual(catalogueCoverage([entry]),[100,112]);assert(catalogueHasCoverage(entry,102));assert(!catalogueHasCoverage(entry,105));
  const unsupported={...entry,coverage:[],assessment:{state:'unsupported',scope:[coverage[0]]}};
  assert.equal(assessmentState(unsupported,101),'unsupported');
  assert.equal(assessmentState(unsupported,103),'not_yet_assessed');
  assert.equal(assessmentMessage(unsupported,101),'No trajectory available');assert.equal(assessmentMessage(unsupported,103),'Trajectory not yet assessed');
  const app={cometData:{},cometCatalogue:[unsupported],jed:101,cometIds:[],cometStates:{}};
  const cache=new CometFeedbackCache();assert(cache.changed(app));assert(!cache.changed(app));app.jed=103;assert(cache.changed(app));
});
test('short, dense, gapped strips preserve ownership and finite endpoint interpolation',()=>{
  const segments=coverage.map((c,i)=>({key:String(i),coverage:c,series:{start:c.start,step:(c.end-c.start)/4,states:Array.from({length:5},(_,j)=>[c.start+j*(c.end-c.start)/4,0,0,1,0,0])}}));
  const model={segments};assert.equal(positionAt(model,105),null);assert.equal(positionAt(model,102).x,102);
  const strips=pathStrips(model,102,20);assert.equal(strips.length,3);assert(strips[0].points.at(-1)[0]<102);assert.equal(strips[1].points[0][0],102);
  assert.deepEqual(pathStrips({segments:[]},100,20),[]);
});
test('window acquisition cancels stale work, retries failures and releases deselected data',async()=>{
  const calls=[];let fail=false;
  const source={getObject(){},close(){},loadWindow:async(id,options)=>{calls.push(options);if(fail)throw Error('corrupt');return {segments:[]};}};
  const a=new Acquisition(()=>{},async()=>source);await a.source();
  const context={jed:100,catalogue:[{...entry,periodDays:10,coverage:[{start:0,end:100000,end_inclusive:true}]}]};
  await a.select([entry.id],false,context);assert.equal(a.states[entry.id],'ready');assert.equal(calls.length,1);
  await a.select([entry.id],false,context);assert.equal(calls.length,1);
  fail=true;await a.select([entry.id],false,{...context,jed:200});assert.equal(a.states[entry.id],'error');assert(a.data[entry.id], 'Retain the verified model on replacement failure');
  await a.select([entry.id],false,{...context,jed:300});assert.equal(calls.length,2,'Playback does not retry settled failures');
  fail=false;await a.select([entry.id],true,{...context,jed:200});assert.equal(a.states[entry.id],'ready');
  await a.select([],false,context);assert.deepEqual(a.data,{});
  let release;source.loadWindow=async()=>{await new Promise(r=>release=r);return {segments:[]};};
  const pending=a.select([entry.id],false,context);while (!release) await new Promise(resolve=>setImmediate(resolve));
  a.replace();release();await pending;assert.deepEqual(a.data,{});a.close();
});

test('acquisition shifts the complete display window at coverage boundaries',async()=>{
  const segments=Array.from({length:40},(_,i)=>({key:String(i),coverage:{start:i*100,end:(i+1)*100,end_inclusive:i===39},series:{start:i*100,step:1,states:Array.from({length:101},(_,j)=>[i*100+j,0,0,1,0,0])}}));
  const row={...entry,periodDays:3652.5,coverage:segments.map(s=>s.coverage)};
  const source={getObject(){},close(){},loadWindow:async(id,{start,end})=>({segments:segments.filter(s=>s.coverage.start<=end&&s.coverage.end>=start)})};
  const a=new Acquisition(()=>{},async()=>source);await a.source();
  for(const jed of [0,4000]) {await a.select([row.id],false,{jed,catalogue:[row]});assert.deepEqual(pathStrips(a.data[row.id],jed,row.periodDays),pathStrips({segments,displayWindow:a.data[row.id].displayWindow},jed,row.periodDays));}
  a.close();
});

test('variable grid steps do not change explicit window drawing or Fit',async()=>{
  const segments=Array.from({length:40},(_,i)=>({key:String(i),coverage:{start:i*300,end:(i+1)*300,end_inclusive:i===39},series:{start:i*300,step:300,states:[[i*300,0,0,1,0,0],[(i+1)*300,0,0,1,0,0]]}}));
  const row={...entry,periodDays:3652.5,coverage:segments.map(s=>s.coverage)};
  const source={getObject(){},close(){},loadWindow:async(id,{start,end})=>({segments:segments.filter(s=>s.coverage.start<=end&&s.coverage.end>=start)})};
  const a=new Acquisition(()=>{},async()=>source);await a.source();
  for(const jed of [0,3000,12000]) {await a.select([row.id],false,{jed,catalogue:[row]});const model=a.data[row.id];assert.deepEqual(pathStrips(model,jed,row.periodDays),pathStrips({segments,displayWindow:model.displayWindow},jed,row.periodDays));}
  a.close();
});

test('fresh selection, moving windows and hide preserve useful work without starving loads',async()=>{
  const row={...entry,periodDays:10,coverage:[{start:0,end:10000,end_inclusive:true}]};
  const context=jed=>({jed,catalogue:[row]});
  const calls=[],releases=[];
  let delayed=false;
  const source={getObject:()=>row,close(){},loadWindow:async(id,options)=>{
    calls.push(options);if(delayed)await new Promise(resolve=>releases.push(resolve));
    return {segments:[{key:'block',coverage:row.coverage[0],series:{start:0,step:10000,states:[[0,0,0,1,0,0],[10000,0,0,1,0,0]]}}]};
  }};
  const a=new Acquisition(()=>{},async()=>source);
  await a.select([row.id],false,context(100));assert.equal(a.states[row.id],'ready','Fresh source loads with date context');
  const model=a.data[row.id];a.suspend();await a.select([row.id],false,context(100));
  assert.equal(a.data[row.id],model);assert.equal(calls.length,1,'Hide/show reuses loaded model');
  delayed=true;const pending=a.select([row.id],false,context(200));
  while(!releases.length)await new Promise(r=>setImmediate(r));
  for(const jed of [300,400,500])void a.select([row.id],false,context(jed));
  assert.equal(a.data[row.id],model);assert.equal(calls.length,2);assert(!calls[1].signal.aborted);
  releases.shift()();await pending;
  while(!releases.length)await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,3,'Follow only the latest requested window');
  assert.equal(a.data[row.id],model,'Obsolete window completion must not replace the visible series');
  assert.equal(a.states[row.id],'loading');
  releases.shift()();while(a.requests.size)await new Promise(r=>setImmediate(r));
  assert.equal(a.data[row.id].displayWindow.start,calls[2].start);
  await a.select([],false,context(500));assert.deepEqual(a.data,{});a.close();
});
test('application IDs reject inherited object keys even when a catalogue lists them',()=>{
  for(const id of [...Object.getOwnPropertyNames(Object.prototype),'prototype']) {
    assert(!validCometIds([id]));assert(!validCometIds([id],[{id}]));
  }
});
test('comet queue cancellation retains comet diagnostics',async()=>{
  const {CometDownloadQueue}=await import('../src/unified/comets/source/cometSourceCore.js');
  const queue=new CometDownloadQueue(0), controller=new AbortController();
  const pending=queue.run(controller.signal,()=>{});controller.abort();
  await assert.rejects(pending,error=>error.name==='AbortError'&&/comet/i.test(error.message));
});

test('hidden deselection releases models and windows while retaining selected data',async()=>{
  const row={...entry,periodDays:10,coverage:[{start:0,end:10000,end_inclusive:true}]};
  const source={getObject:()=>row,close(){},loadWindow:async()=>({segments:[]})};
  const a=new Acquisition(()=>{},async()=>source);
  await a.select(['c1','c2'],false,{jed:100,catalogue:[{...row,id:'c1'},{...row,id:'c2'}]});
  const retained=a.data.c2;
  const pending=a.select(['c1','c2','c3'],false,{jed:100,catalogue:['c1','c2','c3'].map(id=>({...row,id}))});
  a.suspend(['c2']);await pending;
  assert.equal(a.windows.c3,undefined);assert.equal(a.data.c3,undefined);
  assert.equal(a.data.c1,undefined);assert.equal(a.windows.c1,undefined);assert.equal(a.loadedWindows.c1,undefined);
  assert.equal(a.states.c1,undefined);assert.equal(a.data.c2,retained);a.close();
});
test('retry on the earlier verified window clears a replacement error without another download',async()=>{
  const row={...entry,periodDays:10,coverage:[{start:0,end:10000,end_inclusive:true}]};
  let fail=false,calls=0;
  const source={getObject:()=>row,close(){},loadWindow:async()=>{calls++;if(fail)throw Error('failed B');return {segments:[]};}};
  const a=new Acquisition(()=>{},async()=>source),context=jed=>({jed,catalogue:[row]});
  await a.select([row.id],false,context(100));const verified=a.data[row.id];
  fail=true;await a.select([row.id],false,context(300));assert.equal(a.states[row.id],'error');
  await a.select([row.id],false,context(100));assert.equal(a.states[row.id],'error');
  await a.select([row.id],true,context(100));assert.equal(a.states[row.id],'ready');
  assert.equal(a.data[row.id],verified);assert.equal(calls,2);a.close();
});
test('drawing and Fit honor zero and negative exclusive coverage endpoints',async()=>{
  const {cometFitPoints}=await import('../src/unified/comets/model.js');
  for(const end of [0,-4]) {
    const start=end-8;
    const series={start,step:2,states:Array.from({length:5},(_,i)=>[start+i*2,0,0,1,0,0])};
    const model={segments:[{key:'segment',coverage:{start,end,end_inclusive:false},series}],displayWindow:{start,end}};
    const strips=pathStrips(model,start+2,10);
    assert(strips[0].points.length>1);assert(strips[0].points.at(-1)[0]<end);
    assert(strips[0].points.flat().every(Number.isFinite));
    const fit=cometFitPoints({c1:model},['c1'],start+2,[{id:'c1',periodDays:10}]);
    assert.equal(fit.length,strips[0].points.length+1);assert(fit.flat().every(Number.isFinite));
  }
});

test('obsolete comet windows cannot publish success or failure after a reversal', async () => {
  for (const fail of [false, true]) {
    const row = { ...entry, periodDays: 10, coverage: [{ start: 0, end: 10000, end_inclusive: true }] };
    let release, delayed = false;
    const source = { getObject: () => row, close() {}, async loadWindow() {
      if (delayed) { await new Promise(resolve => { release = resolve; }); if (fail) throw Error('old window failed'); }
      return { segments: [] };
    } };
    const acquisition = new Acquisition(() => {}, async () => source);
    const context = jed => ({ jed, catalogue: [row], seekGeneration: acquisition.seekGeneration });
    await acquisition.select([row.id], false, context(100));
    const original = acquisition.data[row.id];
    delayed = true;
    acquisition.setSeekGeneration(1);
    const pending = acquisition.select([row.id], false, context(500));
    while (!release) await new Promise(resolve => setImmediate(resolve));
    acquisition.setSeekGeneration(2);
    void acquisition.select([row.id], false, context(100));
    release(); await pending;
    assert.equal(acquisition.data[row.id], original);
    assert.equal(acquisition.states[row.id], 'ready', 'Returning to the cached window settles loading');
    assert.equal(acquisition.requests.size, 0);
    acquisition.close();
  }
});

test('slow moving playback windows publish useful verified data before playback stops', async () => {
  const row = { ...entry, periodDays: 3652.5, coverage: [{ start: 0, end: 100000, end_inclusive: true }] };
  const releases = [], calls = [];
  const source = { getObject: () => row, close() {}, async loadWindow(id, options) {
    calls.push(options);
    await new Promise(resolve => releases.push(resolve));
    return { segments: [{ key: String(options.start), coverage: row.coverage[0], series: {
      start: 0, step: 100000, states: [[0, 0, 0, 1, 0, 0], [100000, 0, 0, 1, 0, 0]],
    } }] };
  } };
  const acquisition = new Acquisition(() => {}, async () => source);
  const context = jed => ({ jed, catalogue: [row] });
  const waitForRequest = async () => { while (!releases.length) await new Promise(resolve => setImmediate(resolve)); };
  try {
    void acquisition.select([row.id], false, context(5000));
    for (let i = 1; i <= 5; i++) {
      await waitForRequest();
      const pending = acquisition.select([row.id], false, context(5000 + i * 64));
      releases.shift()(); await pending;
      assert(acquisition.data[row.id], 'A useful completion must become visible despite the next playback bucket');
      assert(positionAt(acquisition.data[row.id], 5000 + i * 64), 'The current playback date has a verified position');
      assert.equal(acquisition.data[row.id].displayWindow.start, calls[i - 1].start);
    }
  } finally {
    acquisition.close();
    for (const release of releases) release();
  }
});


test('an explicit uncommitted seek invalidates overlapping comet work without reviving the old intent', async () => {
  for (const fail of [false, true]) {
    const row = { ...entry, periodDays: 3652.5, coverage: [{ start: 0, end: 100000, end_inclusive: true }] };
    let release, delayed = false, calls = 0;
    const source = { getObject: () => row, close() {}, async loadWindow() {
      calls++;
      if (delayed) {
        await new Promise(resolve => { release = resolve; });
        if (fail) throw Error('obsolete overlapping window failed');
      }
      return { segments: [] };
    } };
    const acquisition = new Acquisition(() => {}, async () => source);
    const context = (jed, seekGeneration = acquisition.seekGeneration) => ({ jed, catalogue: [row], seekGeneration });
    await acquisition.select([row.id], false, context(5000));
    const original = acquisition.data[row.id];
    delayed = true;
    const pending = acquisition.select([row.id], false, context(5064));
    while (!release) await new Promise(resolve => setImmediate(resolve));
    // App invalidates immediately when the target changes, not when it draws.
    acquisition.setSeekGeneration(1);
    release(); await pending;
    assert.equal(acquisition.data[row.id], original);
    assert.notEqual(acquisition.states[row.id], 'error');
    assert.equal(acquisition.requests.size, 0, 'Uncommitted intent must not restart the previous selection');
    await acquisition.select([row.id], false, context(5064, 0));
    assert.equal(calls, 2, 'A stale acquire continuation cannot revive the old intent');
    delayed = false;
    await acquisition.select([row.id], false, context(5080));
    assert.equal(calls, 3);
    assert.equal(acquisition.states[row.id], 'ready');
    assert.notEqual(acquisition.data[row.id], original);
    acquisition.close();
  }
});


test('whole comet series remain reusable when an explicit seek changes during acquisition', async () => {
  let release;
  const series = { start: 0, step: 100, states: [[0, 0, 0, 1, 0, 0], [100, 0, 0, 1, 0, 0]] };
  const source = { close() {}, async load() { await new Promise(resolve => { release = resolve; }); return { series }; } };
  const acquisition = new Acquisition(() => {}, async () => source);
  const pending = acquisition.select(['1P'], false, { jed: 10 });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  acquisition.setSeekGeneration(1);
  void acquisition.select(['1P'], false, { jed: 20, seekGeneration: 1 });
  release(); await pending;
  assert.equal(acquisition.data['1P'], series, 'Nonwindowed data is independent of seek date');
  assert.equal(acquisition.states['1P'], 'ready');
  acquisition.close();
});
