import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const d=await mkdtemp(join(tmpdir(),'reportforge-restart-'));
const base='http://127.0.0.1:5089', dll=resolve('backend/bin/Debug/net10.0/ReportForge.Api.dll');
const dotnet=process.env.DOTNET_EXE||'dotnet';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let proc;
let logs='';
async function start(){
 logs=''; proc=spawn(dotnet,[dll,'--urls',base],{env:{...process.env,ReportForge__DatabasePath:join(d,'restart.db')},stdio:['ignore','pipe','pipe']}); proc.stdout.on('data',c=>{logs=(logs+c).slice(-10000);});proc.stderr.on('data',c=>{logs=(logs+c).slice(-10000);});
 for(let i=0;i<300;i++){if(proc.exitCode!==null||proc.signalCode!==null)break;try{if((await fetch(base+'/api/health')).ok)return}catch{} await sleep(200);}
 throw Error('Server not ready: '+logs);
}
async function stop(){if(!proc)return;if(proc.exitCode===null && proc.signalCode===null){proc.kill('SIGKILL');await new Promise(r=>proc.once('exit',r));}proc=undefined;}
async function get(id){const r=await fetch(base+'/api/jobs/'+id);assert.equal(r.status,200);return r.json();}
async function waitStatus(id,state){for(let i=0;i<180;i++){const d=await get(id);if(d.job.status===state)return d;await sleep(80);}throw Error('Timed out waiting '+state);}
async function enqueue(region){const r=await fetch(base+'/api/jobs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestKey:crypto.randomUUID(),month:'2026-12',region,faultMode:'None'})});assert.equal(r.status,202);return r.json();}
try{
 await start();
 const first=await enqueue('South');await waitStatus(first.id,'Completed');
 const second=await enqueue('North');await waitStatus(second.id,'Running');
 await stop();
 await start();
 const saved=await get(first.id);assert.equal(saved.job.status,'Completed');
 assert.equal((await fetch(base+'/api/jobs/'+first.id+'/download')).status,200);
 const replay=await waitStatus(second.id,'Completed');assert.equal(replay.job.rowCount,30);
 assert(replay.events.some(e=>e.message.includes('Recovered interrupted')));
 assert.equal(replay.events.filter(e=>e.state==='Completed').length,1);
 console.log('PASS: completed CSV survives abrupt restart; in-flight job recovered and committed exactly one result.');
}finally{await stop();await rm(d,{recursive:true,force:true});}
