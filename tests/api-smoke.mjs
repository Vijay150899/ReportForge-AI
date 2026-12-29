import assert from 'node:assert/strict';
const base=process.env.API_BASE||'http://127.0.0.1:5087';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function call(path,options={},expected=200){
 const r=await fetch(base+'/api'+path,options);
 assert.equal(r.status,expected,path+' HTTP '+r.status);
 return r.json();
}
async function create(input,expected=202){return call('/jobs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)},expected)}
async function until(id,states,ms=20000){
 const start=Date.now();
 while(Date.now()-start<ms){const d=await call('/jobs/'+id);if(states.includes(d.job.status))return d;await pause(120);}
 throw Error('Timed out: '+id);
}
const createInput=(faultMode='None',region='South')=>({requestKey:crypto.randomUUID(),month:'2026-12',region,faultMode});
await call('/health');
await create({...createInput(),region:'Mars'},400);
console.log('PASS: invalid input rejected');
const input=createInput();
const job=await create(input);
const dup=await create(input,200);
assert.equal(dup.id,job.id);
await create({...input,region:'North'},409);
assert.equal((await call('/jobs')).filter(x=>x.id===job.id).length,1);
console.log('PASS: durable enqueue, idempotency, payload conflict');
const done=await until(job.id,['Completed']);
assert.equal(done.job.rowCount,30);assert.equal(done.job.attempts,1);
assert.deepEqual(done.events.map(e=>e.state),['Queued','Running','Completed']);
const csv=await fetch(base+'/api/jobs/'+job.id+'/download');assert.equal(csv.status,200);
assert.match(csv.headers.get('content-disposition'),/attachment/);
const lines=(await csv.text()).trim().split(/\r?\n/);assert.equal(lines.length,31);
for(const line of lines.slice(1)){const fields=line.split(',');assert.equal(fields[2],'South');assert.equal(Number(fields[4])*Number(fields[5]),Number(fields[6]));}
console.log('PASS: real CSV download, audit history, 30 filtered rows and totals');
const transient=await create(createInput('Transient','All'));
const recovered=await until(transient.id,['Completed'],25000);
assert.equal(recovered.job.attempts,2);assert.equal(recovered.job.rowCount,120);
assert(recovered.events.some(e=>e.state==='RetryScheduled'));
console.log('PASS: simulated transient failure recovered at attempt 2');
const permanent=await create(createInput('Permanent'));
await until(permanent.id,['Running']);
const cancelled=await create(createInput('None','North'));
await call('/jobs/'+cancelled.id+'/cancel',{method:'POST'});
await call('/jobs/'+cancelled.id+'/download',{},409);
assert.equal((await until(cancelled.id,['Cancelled'])).job.status,'Cancelled');
console.log('PASS: queued cancellation; cancelled output unavailable');
const failed=await until(permanent.id,['Failed'],25000);
assert.equal(failed.job.attempts,3);assert.equal(failed.events.filter(e=>e.state==='RetryScheduled').length,2);
await call('/jobs/'+permanent.id+'/download',{},409);
await call('/jobs/'+job.id+'/cancel',{method:'POST'},409);
console.log('PASS: bounded retries, terminal failure, completed cancel rejected');
await call('/jobs/'+crypto.randomUUID(),{},404);
console.log('PASS: unknown ID returns 404');
