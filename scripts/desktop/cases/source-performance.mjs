import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cpus } from 'node:os';
import { stores, invoke } from '../config.mjs';
import { openMod, until, delay } from '../runtime.mjs';
import { startProcessSampler } from '../process-sampler.mjs';
import { summarize } from '../../shared/sample-statistics.mjs';
import { createTestRun } from '../../shared/test-report.mjs';
import { fileHash } from '../../shared/test-output.mjs';
import { connectDesktopCdp } from '../cdp-client.mjs';

/** @param {string[]} written @param {(string|null)[]} accepted @param {number} published */
export function assertSourceNames(written, accepted, published) {
  assert.equal(accepted.length, published);
  assert.equal(accepted.at(-1), written.at(-1));
  // A burst may split into several batches. Every accepted row must advance through the actual writes.
  let start = 0;
  for (const name of accepted) {
    const index = name === null ? -1 : written.indexOf(name, start);
    assert.ok(index >= 0, JSON.stringify({ written, accepted, published }));
    start = index + 1;
  }
}

/** @typedef {{kind:string,state?:string,waiting?:boolean,sessionUpdates?:number,accepted?:boolean,id?:string}} SourceEvent */
/** @typedef {{name:string,args:unknown[],after:(callback:()=>void)=>void}} SyncAction */

/** Runs inside the measured WebView. Observe the application's decoded deliveries once.
 * @param {{isWaiting:(root:string)=>boolean,$onAction:(callback:(action:SyncAction)=>void)=>()=>void}} sync
 * @param {{modRoot:string,sessionId:string}} target
 * @param {{events:SourceEvent[],acceptedNames:(string|null)[],marker:string|null}} audit
 * @param {(marker:string)=>string|null} readName
 */
export function observeSourceChanges(sync, target, audit, readName) {
  /** @type {Map<string,SourceEvent>} */
  const pending = new Map();
  return sync.$onAction(({ name, args, after }) => {
    if (name === 'setWaiting') {
      const previous = sync.isWaiting(target.modRoot);
      after(() => {
        const waiting = sync.isWaiting(target.modRoot);
        if (previous !== waiting) audit.events.push({ kind: 'waiting', waiting });
      });
    } else if (name === 'setSourceStatus') {
      const state = /** @type {{root:string,state:string}} */ (args[0]);
      if (state.root === target.modRoot) audit.events.push({ kind: 'sourceStatus', state: state.state });
    } else if (name === 'receive') {
      const entry = /** @type {{id:string,event:{reason:string,result:{sessionUpdates:{sessionId:string}[]}}|null}} */ (args[0]);
      if (entry.event?.reason !== 'refresh') return;
      const updates = entry.event.result.sessionUpdates;
      if (!updates.some((update) => update.sessionId === target.sessionId)) return;
      const record = { kind: 'saved', id: entry.id, sessionUpdates: updates.length, accepted: false };
      pending.set(entry.id, record);
      audit.events.push(record);
    } else if (name === 'complete') {
      const id = String(args[0]);
      const record = pending.get(id);
      if (!record) return;
      pending.delete(id);
      record.accepted = true;
      if (audit.marker && audit.events.includes(record)) audit.acceptedNames.push(readName(audit.marker));
    }
  });
}

/** @param {Array<()=>Promise<unknown>>} tasks @param {unknown} [original] */
export async function releaseSourceChecks(tasks, original) {
  const errors = [];
  for (const release of tasks) {
    try {
      await release();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    if (original !== undefined) errors.unshift(original);
    throw new AggregateError(errors, errors.map(String).join('\n'));
  }
}

/** @typedef {{kind:string,sessions:number,round:number,milliseconds:number,afterWriteMs:number,writeOffsetsMs:number[],acceptedNames:(string|null)[],published:number,queries:Record<string,number>}} SourceSample */
/** @param {{app:Awaited<ReturnType<typeof import('../runtime.mjs').startDesktop>>,fixture:Awaited<ReturnType<typeof import('../sample.mjs').prepareSample>>,check:(name:string,operation:()=>Promise<void>)=>Promise<void>,options:{rounds:number,warmup:number,soak:number},artifacts:string,runs:import('../../shared/test-report.mjs').TestRun[]}} context */
export async function sourcePerformance({ app, fixture, check, options, artifacts, runs }) {
  const { main: page } = app;
  await page.evaluate(stores + '.get("settings").setWatchFileChanges(true)');
  await until(() => page.evaluate('(async()=> (await ' + invoke + '("read_settings")).value.watchFileChanges)()'), 'file watching enabled');
  let evaluate = page.evaluate.bind(page);
  let send = app.session.send.bind(app.session);
  /** @type {Awaited<ReturnType<typeof connectDesktopCdp>>|undefined} */
  let cdp;
  const diagnostics = /** @type {string[]} */ ([]);
  const table = join(fixture.mod, 'data/hulls/ship_data.csv');
  const descriptor = fixture.descriptor;
  const originalCsv = await readFile(table, 'utf8');
  const originalInfo = await readFile(descriptor, 'utf8');
  const first = originalCsv.split('\n').find((line, index) => index > 0 && line.split(',')[1]?.trim() && !line.startsWith('#'));
  assert.ok(first, 'The source performance sample has a ship row');
  const sourceRow = first;
  const header = originalCsv.slice(0, originalCsv.indexOf('\n')).split(','),
    columns = first.split(','),
    nameIndex = header.indexOf('name');
  assert.ok(nameIndex >= 0 && columns[nameIndex]);
  const sourceInfoHash = await fileHash(join(fixture.source, 'mod_info.json'));
  const sourceCsvHash = await fileHash(join(fixture.source, 'data/hulls/ship_data.csv'));
  /** @type {SourceSample[]} */
  const samples = [];
  /** @type {Record<string,Awaited<ReturnType<Awaited<ReturnType<typeof startProcessSampler>>['finish']>> & {workMilliseconds:number}>} */
  const processes = {};
  /** @type {Record<string,Record<string,number>>} */
  const heaps = {};
  /** @type {string[]} */
  const extraSessions = [];
  const cases = ['descriptor', 'csv', 'same-content', 'burst-20', 'rescan', 'changed-rescan'];
  const state = stores + '.get("csv-editor").getCsvModState(window.__desktopTarget.modRoot).documents.ships';
  let csv = originalCsv;
  let info = originalInfo;
  await app.session.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1.5, mobile: false });
  await app.session.send('Performance.enable');
  await page.evaluate(`(()=>{
    const fetch=window.fetch;
    window.__sourceAudit={events:[],queries:{}};
    window.fetch=function(input,...args){
      const command=String(input).split('/').at(-1);
      if(command.startsWith('query_'))window.__sourceAudit.queries[command]=(window.__sourceAudit.queries[command]??0)+1;
      if(command==='query_csv_source_options'){
        const payload=JSON.parse(args[0].body).payload;
        const key=command+':'+payload.source;
        window.__sourceAudit.queries[key]=(window.__sourceAudit.queries[key]??0)+1;
      }
      return fetch.call(this,input,...args);
    };
    window.__restoreSourceFetch=()=>{window.fetch=fetch;};
  })()`);
  const sampler = await startProcessSampler(app.environment.nativeDesktop.pid);
  /** @param {string} key @param {()=>Promise<void>} operation */
  async function phase(key, operation) {
    console.log('PHASE ' + key);
    await sampler.phase(key);
    const started = performance.now();
    try {
      await operation();
    } finally {
      const workMilliseconds = performance.now() - started;
      const stats = await sampler.finish(key);
      assert.ok(stats.milliseconds >= workMilliseconds, key + ' spans the whole workload');
      processes[key] = { ...stats, workMilliseconds };
      const metrics = await send('Performance.getMetrics');
      heaps[key] = Object.fromEntries(
        metrics.metrics
          .filter((item) => ['JSHeapUsedSize', 'JSHeapTotalSize', 'Documents', 'Nodes', 'JSEventListeners'].includes(item.name))
          .map((item) => [item.name, item.value]),
      );
    }
  }
  let failure;
  try {
    await phase('empty-idle', () => delay(15000));
    const manifest = await openMod(page, fixture.mod, fixture.game, 'ships');
    await until(
      () => page.evaluate(state + '.rowOrder.length>0 && document.querySelectorAll("[data-row-key]").length>0'),
      'source table ready',
    );
    cdp = await connectDesktopCdp(app.config.endpoint);
    cdp.on('Runtime.exceptionThrown', (detail) => diagnostics.push(JSON.stringify(detail)));
    cdp.on('Runtime.consoleAPICalled', (detail) => {
      if (detail.type === 'error' || detail.type === 'warning') diagnostics.push(JSON.stringify(detail));
    });
    await cdp.send('Runtime.enable');
    await app.disconnectDriver();
    evaluate = /** @type {typeof page.evaluate} */ (cdp.evaluate);
    send = /** @type {typeof app.session.send} */ (cdp.send);
    // Emulation belongs to its CDP session and ends when the opening driver disconnects.
    await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1.5, mobile: false });
    const viewport = await evaluate(
      '({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,layoutWidth:document.documentElement.clientWidth,layoutHeight:document.documentElement.clientHeight})',
    );
    assert.deepEqual(viewport, { width: 1360, height: 860, dpr: 1.5, layoutWidth: 1360, layoutHeight: 860 });
    await send('Performance.enable');
    await evaluate(`(()=>{
      window.__stopSourceAudit=(${observeSourceChanges.toString()})(${stores}.get('project-sync'),window.__desktopTarget,window.__sourceAudit,
        marker=>Object.values(${state}.rows).find(row=>row.data.name?.startsWith(marker))?.data.name??null);
    })()`);
    await evaluate(invoke + '("plugin:window|set_focus",{label:"main"})');
    await delay(3000);
    /** @param {string} kind @param {number} count @param {number} round */
    async function measure(kind, count, round) {
      const marker = 'SourcePerformance_' + count + '_' + round + '_' + kind;
      const editsTable = kind === 'csv' || kind === 'burst-20';
      await evaluate(
        `void Object.assign(window.__sourceAudit,{events:[],queries:{},acceptedNames:[],marker:${JSON.stringify(editsTable ? marker : null)}})`,
      );
      const writeOffsetsMs = /** @type {number[]} */ ([]);
      const written = /** @type {string[]} */ ([]);
      const started = performance.now();
      /** @param {string} path @param {string} content */
      async function write(path, content) {
        await writeFile(path, content, 'utf8');
        writeOffsetsMs.push(performance.now() - started);
      }
      let expected = 'true';
      if (kind === 'descriptor' || kind === 'changed-rescan') {
        info = originalInfo.replace(/"name"\s*:\s*"[^"]*"/, '"name":' + JSON.stringify(marker));
        await write(descriptor, info);
        expected = stores + '.get("project").getManifest(window.__desktopTarget.modRoot).modInfo.name===' + JSON.stringify(marker);
      } else if (editsTable) {
        const writes = kind === 'csv' ? 1 : 20;
        for (let index = 0; index < writes; index++) {
          const next = [...columns];
          const name = index === writes - 1 ? marker : marker + '_' + index;
          next[nameIndex] = name;
          written.push(name);
          csv = originalCsv.replace(sourceRow, next.join(','));
          await write(table, csv);
          if (index < writes - 1) await delay(10);
        }
        expected =
          'Object.values(' +
          state +
          '.rows).some(row=>row.data.name===' +
          JSON.stringify(marker) +
          ') && document.querySelector(".table-panel").textContent.includes(' +
          JSON.stringify(marker) +
          ')';
      } else if (kind === 'same-content') await write(table, csv);
      if (kind === 'rescan' || kind === 'changed-rescan')
        await evaluate(invoke + '("retry_source_watch",{root:' + JSON.stringify(manifest.modRoot) + '})');
      /** @type {{events:SourceEvent[],queries:Record<string,number>,acceptedNames:(string|null)[]}} */
      const result = await evaluate(`(async()=>{
        const started=performance.now();
        while(performance.now()-started<30000){
          const sync=${stores}.get('project-sync'),audit=window.__sourceAudit;
          if(audit.events.some(e=>(e.kind==='sourceStatus'&&e.state==='watching')||(e.kind==='waiting'&&e.waiting===false))&&!sync.isWaiting(window.__desktopTarget.modRoot)&&sync.pending.length===0&&(${expected})){
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            return audit;
          }
          await new Promise(r=>setTimeout(r,5));
        }
        throw Error('Source performance refresh timeout: '+JSON.stringify(window.__sourceAudit));
      })()`);
      const milliseconds = performance.now() - started;
      const afterWriteMs = milliseconds - (writeOffsetsMs.at(-1) ?? 0);
      const saved = result.events.filter((event) => event.kind === 'saved');
      const context = JSON.stringify({ kind, count, round, events: result.events, accepted: result.acceptedNames });
      if (kind === 'same-content') assert.equal(saved.length, 0, context);
      else if (kind !== 'rescan') assert.ok(saved.length > 0, context);
      for (const event of saved) {
        assert.equal(event.sessionUpdates, count, context);
        assert.equal(event.accepted, true, context);
      }
      if (editsTable) assertSourceNames(written, result.acceptedNames, saved.length);
      samples.push({
        kind,
        sessions: count,
        round,
        milliseconds,
        afterWriteMs,
        writeOffsetsMs,
        acceptedNames: result.acceptedNames,
        published: saved.length,
        queries: result.queries,
      });
      let run = runs.find((run) => run.parameters.sessions === count && run.parameters.operation === kind);
      if (!run) {
        run = createTestRun({
          scenario: 'sources',
          parameters: { sessions: count, operation: kind },
          units: { sessions: 'sessions' },
          execution: 'native',
          completion: '来源变化完成正式接纳；记录通知和查询次数',
          environment: { ...app.environment, ...viewport },
          warmup: options.warmup,
          rounds: options.rounds,
          samples: [],
          resources: { processes, heaps, released: false },
        });
        runs.push(run);
      }
      run.samples.push({
        iteration: round,
        phase: round < 0 ? 'warmup' : round < options.rounds ? 'measurement' : 'soak',
        metrics: { milliseconds, afterWrite: afterWriteMs, published: saved.length },
        assertions: [],
      });
    }
    for (const count of [1, 2]) {
      if (count === 2) {
        const next = await evaluate(
          invoke + '("open_project_session",{payload:' + JSON.stringify({ modRoot: fixture.mod, starsectorRoot: fixture.game }) + '})',
        );
        extraSessions.push(next.sessionId);
        await evaluate(
          invoke +
            '("query_csv_table_index",{payload:' +
            JSON.stringify({
              sessionId: next.sessionId,
              table: 'ships',
              initialCount: 50,
              search: null,
              searchField: 'id-name',
              validationColumns: [],
            }) +
            '})',
        );
      }
      await phase(count + '-idle', () => delay(15000));
      for (const kind of cases)
        await phase(count + '-' + kind, async () => {
          for (let round = -options.warmup; round < options.rounds; round++) await measure(kind, count, round);
        });
    }
    await phase('soak', async () => {
      const started = performance.now();
      for (let round = options.rounds; performance.now() - started < options.soak * 1000; round++) {
        await measure(cases[round % cases.length] ?? 'csv', 2, round);
        if (round % 30 === 0) {
          const metrics = await send('Performance.getMetrics');
          heaps['soak-' + round] = Object.fromEntries(
            metrics.metrics
              .filter((item) => ['JSHeapUsedSize', 'Documents', 'Nodes', 'JSEventListeners'].includes(item.name))
              .map((item) => [item.name, item.value]),
          );
        }
      }
    });
    await phase('final-idle', () => delay(15000));
    await evaluate(invoke + '("plugin:window|minimize",{label:"main"})');
    await phase('background-idle', () => delay(15000));
    await check('Source performance rounds completed with no source issues', async () => {
      assert.ok(samples.length >= options.rounds * cases.length * 2);
      assert.equal(await evaluate(stores + '.get("project-sync").sourceIssues.length'), 0);
      assert.deepEqual(diagnostics, []);
    });
    await check('The measurement connection retains the requested viewport through the workload', async () => {
      assert.deepEqual(
        await evaluate(
          '({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,layoutWidth:document.documentElement.clientWidth,layoutHeight:document.documentElement.clientHeight})',
        ),
        viewport,
      );
    });
    await check('Original source descriptor and CSV retain their SHA-256', async () => {
      assert.equal(await fileHash(join(fixture.source, 'mod_info.json')), sourceInfoHash);
      assert.equal(await fileHash(join(fixture.source, 'data/hulls/ship_data.csv')), sourceCsvHash);
    });
    const statistics = Object.fromEntries(
      [1, 2].flatMap((count) =>
        cases.map((kind) => {
          const rows = samples.filter((row) => row.sessions === count && row.kind === kind && row.round >= 0 && row.round < options.rounds);
          return [
            count + '-' + kind,
            {
              milliseconds: summarize(rows.map((row) => row.milliseconds)),
              afterWriteMs: summarize(rows.map((row) => row.afterWriteMs)),
              published: rows.reduce((sum, row) => sum + row.published, 0),
              queries: rows.reduce((totals, row) => {
                for (const [name, count] of Object.entries(row.queries)) totals[name] = (totals[name] ?? 0) + count;
                return totals;
              }, /** @type {Record<string,number>} */ ({})),
            },
          ];
        }),
      ),
    );
    await writeFile(join(artifacts, 'process-samples.json'), JSON.stringify(sampler.samples) + '\n', 'utf8');
    const chunks = /** @type {string[]} */ ([]);
    cdp.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => chunks.push(String(chunk)));
    await send('HeapProfiler.takeHeapSnapshot');
    await writeFile(join(artifacts, 'completed.heapsnapshot'), chunks.join(''), 'utf8');
    return {
      environment: { ...app.environment, ...viewport, cpu: cpus()[0]?.model, ...sampler.environment },
      sample: { source: fixture.source, tables: manifest.entitySummaries },
      samples,
      statistics,
      processes,
      heaps,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await releaseSourceChecks(
      [
        () => sampler.close(),
        () => evaluate('window.__stopSourceAudit?.();window.__restoreSourceFetch?.()'),
        ...extraSessions.map(
          (sessionId) => () => evaluate(invoke + '("close_project_session",{payload:{sessionId:' + JSON.stringify(sessionId) + '}})'),
        ),
        async () => cdp?.close(),
      ],
      failure,
    );
  }
}
