import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { runTestProcess } from '../shared/test-process.mjs';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { commandTool } from '../shared/windows-test-tool.mjs';

// Point the real session at a line-based peer and reuse the driver's actual Windows launcher.
// The process deadline must never include another compiler invocation.
const client = `
 import assert from 'node:assert/strict';
 import {mock} from 'node:test';
 import {join} from 'node:path';
 if(process.platform==='win32'){
    const tool=process.env.SESSION_TOOL;
    assert.ok(tool);
    mock.module('./scripts/shared/windows-test-tool.mjs',{exports:{commandTool:()=>tool}});
 }
 const runtime=await import('./scripts/java-analysis/runtime.mjs');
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
 const assert=require('node:assert/strict');
 const {join}=require('node:path');
 const request=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8'));
 assert.deepEqual(request,{configRoot:join(process.env.SESSION_ROOT,'config'),java:process.execPath});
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
      const tool = process.platform === 'win32' ? await commandTool() : undefined;
      const result = await runTestProcess(
        {
          exe: process.execPath,
          cwd: process.cwd(),
          env: { ...process.env, SESSION_ROOT: work.root, SESSION_CASE: kind, SESSION_TOOL: tool },
        },
        ['--experimental-test-module-mocks', '--input-type=module', '-e', client],
        { timeoutMs: 15000 },
      );
      assert.equal(result.status, 0, result.stderr.toString());
      assert.match(result.stdout.toString(), /peer-released/);
    });
  });
}
