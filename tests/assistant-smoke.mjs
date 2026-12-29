import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir=await mkdtemp(join(tmpdir(),'reportforge-ai-'));
let received=0;
const mock=createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;
 try{
 const body=JSON.parse(raw);received++;
 assert.equal(req.url,'/api/chat');assert.equal(body.model,'qwen3:0.6b');
 assert.equal(body.think,false);assert.deepEqual(body.tools.map(x=>x.function.name),['draft_report','latest_report_status']);
 const p=body.messages[1].content;
 let tool;
 if(p==='status')tool={name:'latest_report_status',arguments:{scope:'latest'}};
 else if(p==='unknown')tool={name:'delete_all_reports',arguments:{}};
 else if(p==='badregion')tool={name:'draft_report',arguments:{month:'2026-12',region:'Mars'}};
 else if(p==='wrongtype')tool={name:'draft_report',arguments:{month:202612,region:'South'}};
 else if(p==='clarify'||p==='What is the status of the latest report?'){res.setHeader('content-type','application/json');res.end(JSON.stringify({message:{content:'Ask for a region.'}}));return;}
 else tool={name:'draft_report',arguments:{month:'2026-12',region:'South'}};
 res.setHeader('content-type','application/json');
 res.end(JSON.stringify({message:{tool_calls:[{function:tool}]}}));
 } catch(e){res.statusCode=500;res.end(String(e));}
});
await new Promise(r=>mock.listen(0,'127.0.0.1',r));
const port=mock.address().port;
const backend=fileURLToPath(new URL('../backend/bin/Debug/net10.0/ReportForge.Api.dll',import.meta.url));
const child=spawn(process.env.DOTNET_COMMAND||'dotnet',[backend,'--urls','http://127.0.0.1:5089'],{env:{...process.env,ReportForge__DatabasePath:join(dir,'test.db'),ReportAssistant__OllamaPort:String(port)},stdio:['ignore','pipe','pipe']});
let logs='';child.stdout.on('data',d=>logs+=d);child.stderr.on('data',d=>logs+=d);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const base='http://127.0.0.1:5089/api';
async function call(path,data,code=200){
 const r=await fetch(base+path,data===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
 const b=await r.json();assert.equal(r.status,code,path+' '+JSON.stringify(b));return b;
}
try{
 let ready=false;
 for(let i=0;i<240;i++){try{await call('/health');ready=true;break;}catch{await sleep(250);}}
 assert(ready,logs);
 const ask=(prompt,code=200)=>call('/assistant/ask',{prompt},code);
 await ask('',400);
 const noJobs=await ask('status');assert.equal(noJobs.kind,'status');assert.equal(noJobs.job,null);
 const draft=await ask('Generate December 2026 South region sales report');assert.equal(draft.kind,'draft');assert.equal(draft.month,'2026-12');assert.equal(draft.region,'South');
 assert.equal((await call('/jobs')).length,0);console.log('PASS: real HTTP model-tool request and validated draft; no creation before confirmation');
 await ask('unknown',422);await ask('badregion',422);await ask('wrongtype',422);
 assert.equal((await ask('clarify')).kind,'clarify');assert.equal((await call('/jobs')).length,0);
 console.log('PASS: unknown tool, invalid arguments and unselected tool do not create jobs');
 const req={requestKey:crypto.randomUUID(),month:draft.month,region:draft.region,faultMode:'None'};
 const job=await call('/jobs',req,202);assert.equal((await call('/jobs',req,200)).id,job.id);
 let done;
 for(let i=0;i<120;i++){done=(await call('/jobs/'+job.id)).job;if(done.status==='Completed')break;await sleep(250);}
 assert.equal(done.status,'Completed');assert.equal(done.rowCount,30);
 const status=await ask('status');assert.equal(status.job.id,job.id);assert.equal(status.job.status,'Completed');assert.equal(status.job.rowCount,30);
 console.log('PASS: confirmed draft creates 30-row job, repeat is idempotent, status tool returns database values');
 const fallback=await ask('What is the status of the latest report?');assert.equal(fallback.tool,'C# fallback: latest_report_status');assert.equal(fallback.job.id,job.id);assert.equal(fallback.job.status,'Completed');assert.equal((await call('/jobs')).length,1);console.log('PASS: model omitted tool; explicit latest status answered by labeled read-only C# fallback');
 assert.equal(received,8);
 await new Promise(r=>mock.close(r));
 await ask('status',503);
 console.log('PASS: unavailable local model returns explicit 503; manual API still healthy');await call('/health');
} finally {
 child.kill();mock.close();
 await new Promise(r=>{if(child.exitCode!==null)r();else child.once('exit',r);});
 await rm(dir,{recursive:true,force:true});
}
