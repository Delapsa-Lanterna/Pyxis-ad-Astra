import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { TestWorkspace } from '../shared/test-workspace.mjs';

// Use a real line-based peer. Only replace the path of the compiled Java test harness.
const client = `
 import assert from 'node:assert/strict';
 import {mock} from 'node:test';
 import {join} from 'node:path';
 import * as runtime from './scripts/java-analysis/runtime.mjs';
 const root=process.env.SESSION_ROOT;
 mock.module('./scripts/java-analysis/runtime.mjs',{exports:{...runtime,root,executable:process.execPath}});
 const {Session}=await import('./scripts/java-analysis/session.mjs');
 const session=await Session.start(join(root,'config'),process.execPath);
 const kind=process.env.SESSION_CASE;
 const hello=await session.hello();
 assert.ok(hello.value.pid>0);
 // Start the deliberately short request deadline only after the peer acknowledged startup.
 session.timeout=900;
 if(kind==='ok'){
    const data=await Promise.all([session.request('first'),session.request('second')]);
    assert.deepEqual(data.map(v=>v.value),['first','second']);
    await session.close();
    await session.close();
 }else if(kind==='stuck-close'){
    await assert.rejects(session.close(),/shutdown|exit/i);
 }else{
    const cases=await Promise.allSettled([session.request(kind),session.request('queued')]);
    for(const result of cases){
      assert.equal(result.status,'rejected');
      assert.match(String(result.reason),kind==='stall'?/timed out/i:kind==='wrong-id'?/id.*999/i:/JSON|malformed/i);
    }
    assert.equal(session.pending.size,0);
    await assert.rejects(session.close(),/timed out|999|JSON|malformed/i);
 }
 assert.throws(()=>process.kill(hello.value.pid,0),{code:'ESRCH'});
 console.log('peer-released');
`;
const peer = `
 const reader=require('node:readline').createInterface({input:process.stdin});
 const timer=setTimeout(()=>process.exit(42),10000);
 reader.on('line',line=>{
   const {op,id}=JSON.parse(line);
   if(op==='hello')return console.log(JSON.stringify({id,result:{pid:process.pid}}));
   if(op==='stall'||op==='queued')return;
   if(op==='malformed')return console.log('{');
   if(op==='wrong-id')return console.log(JSON.stringify({id:999,result:'unexpected'}));
   if(op==='shutdown'){
      console.log(JSON.stringify({id,result:{}}));
      if(process.env.SESSION_CASE!=='stuck-close'){clearTimeout(timer);reader.close();process.stdin.pause();}
      return;
   }
   console.log(JSON.stringify({id,result:op}));
 });
`;
for (const kind of ['ok', 'stall', 'malformed', 'wrong-id', 'stuck-close']) {
  test('analysis session releases the actual peer on ' + kind, async () => {
    const work = await TestWorkspace.create(tmpdir(), 'analysis session 中文');
    await work.run(async () => {
      await writeFile(work.path('run'), peer);
      const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', client], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, SESSION_ROOT: work.root, SESSION_CASE: kind },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /peer-released/);
    });
  });
}
