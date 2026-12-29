import { Component, OnInit, OnDestroy, computed, signal } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { DatePipe } from '@angular/common';

type Status = 'Queued'|'Running'|'RetryScheduled'|'Completed'|'Failed'|'Cancelled';
type Job = { id:string; month:string; region:string; faultMode:string; status:Status; attempts:number; createdUtc:string; updatedUtc:string; nextAttemptUtc:string|null; rowCount:number|null; error:string|null };
type Detail = { job:Job; events:{createdUtc:string;state:string;message:string}[] };
type AssistantResponse = { kind:'draft'|'status'|'clarify'; tool?:string; text:string; month?:string; region?:string; job?:Job|null };
type Create = {requestKey:string;month:string;region:string;faultMode:string};
@Component({
 selector:'app-root', imports:[DatePipe],
 template: `
 <header class="top"><div class="brand"><span class="mark">RF</span><div><strong>ReportForge</strong><small>EXPORT OPERATIONS</small></div></div><div class="online"><span [class.offline]="!connected()"></span>{{connected()?'Local worker online':'API disconnected'}}</div></header>
 <main>
  <section class="hero"><div><p class="eyebrow">OPERATIONS / REPORTING</p><h1>Reports that keep moving.</h1><p>Queue data exports, observe retries and download the finished report without blocking your application.</p></div><div class="hero-tag"><span>01</span> Durable background jobs<br><small>Local demo · Synthetic sales data</small></div></section>
  <section class="stats">
   @for (card of metrics(); track card.label) { <article><div>{{card.label}}</div><strong>{{card.count}}</strong><small>{{card.caption}}</small></article> }
  </section>
  @if (error()) { <div class="alert" role="alert">{{error()}}</div> }
  @if (notice()) { <div class="notice" role="status">{{notice()}}</div> }
  <section class="panel assistant">
   <div class="label">LOCAL AI · OLLAMA</div>
   <h2>AI Report Assistant</h2>
   <p>Describe an export or ask for the latest report status. Review every proposed export before creating it.</p>
   <form (submit)="$event.preventDefault(); askAssistant()">
    <label>Ask the assistant<textarea rows="2" maxlength="500" [disabled]="assistantBusy()" [value]="prompt()" (input)="prompt.set($any($event.target).value)" placeholder="Generate December 2026 South region sales report"></textarea></label>
    <div class="assistant-actions">
     <button type="submit" class="primary" [disabled]="assistantBusy() || !prompt().trim()">{{assistantBusy()?'Asking local model…':'Ask assistant'}}</button>
     <button type="button" class="secondary" [disabled]="assistantBusy()" (click)="prompt.set('What is the status of the latest report?')">Example: latest status</button>
    </div>
   </form>
   @if(assistantError()){<div class="alert" role="alert">{{assistantError()}}</div>}
   @if(assistantResult(); as result){
    <div class="assistant-result">
     @if(result.tool){<div class="label">SELECTED TOOL: {{result.tool}}</div>}
     <p>{{result.text}}</p>
     @if(result.kind==='draft'){
      <div><strong>{{result.month}} · {{result.region}}</strong> · Normal export</div>
      @if(draft()){<button class="primary" [disabled]="busy() || assistantBusy()" (click)="confirmDraft()">Confirm and queue report →</button>}
     }
     @if(result.job; as j){
      <div><strong>{{j.month}} · {{j.region}}</strong> · {{j.status}} · Attempt {{j.attempts}}/3</div>
      <button class="secondary" (click)="select(j.id)">Inspect verified job</button>
     }
    </div>
   }
  </section>
  <div class="work">
   <section class="panel compose">
    <div class="label">NEW EXPORT</div><h2>Configure report</h2><p>Generate CSV reports from a seeded SQLite sales dataset.</p>
    <label>Reporting month<select [value]="month()" (change)="month.set($any($event.target).value)"><option>2026-10</option><option>2026-11</option><option>2026-12</option></select></label>
    <label>Sales region<select [value]="region()" (change)="region.set($any($event.target).value)">@for(r of regions;track r){<option>{{r}}</option>}</select></label>
    <label>Demo failure mode<select [value]="fault()" (change)="fault.set($any($event.target).value)"><option value="None">Normal (no failure)</option><option value="Transient">Fail first attempt, retry successfully</option><option value="Permanent">Fail all three attempts</option></select></label>
    <button class="primary" [disabled]="busy()" (click)="enqueue(false)">{{busy()?'Submitting…':'Queue CSV export'}} <span>→</span></button>
    <button class="secondary" [disabled]="busy() || !lastRequest()" (click)="enqueue(true)">Replay last request ID</button>
    <div class="fine"><b>Idempotency demo:</b> replaying the same request ID returns the same job, never another export. New export uses a new ID.</div>
   </section>
   <section class="panel jobs">
    <div class="panel-head"><div><div class="label">LIVE QUEUE</div><h2>Report jobs</h2></div><button class="ghost" (click)="refresh()">Refresh ↻</button></div>
    <p class="subtle">Automatic polling · most recent 100</p>
    @if (!jobs().length) {<div class="empty">No exports yet. Queue a report to see its lifecycle.</div>}
    @for (j of jobs(); track j.id) {
     <button class="job-row" [class.chosen]="selectedId()===j.id" (click)="select(j.id)">
      <div class="job-main"><strong>{{j.month}} · {{j.region}}</strong><small>{{j.id.slice(0,8)}} · {{j.faultMode}} · {{j.createdUtc | date:'shortTime'}}</small></div>
      <div class="job-meta"><span [class]="'badge '+j.status">{{j.status === 'RetryScheduled' ? 'Retry scheduled' : j.status}}</span><small>Attempt {{j.attempts}}/3</small></div>
     </button>
    }
   </section>
   <section class="panel detail">
    <div class="label">AUDIT TRAIL</div><h2>Job details</h2>
    @if (detail(); as d) {
     <div class="statusline"><span [class]="'badge '+d.job.status">{{d.job.status === 'RetryScheduled'?'Retry scheduled':d.job.status}}</span><small>Attempt {{d.job.attempts}}/3</small></div>
     <dl><dt>Report</dt><dd>{{d.job.month}} · {{d.job.region}}</dd><dt>Rows</dt><dd>{{d.job.rowCount ?? '—'}}</dd><dt>Last update</dt><dd>{{d.job.updatedUtc | date:'mediumTime'}}</dd>
     @if(d.job.nextAttemptUtc){<dt>Next run</dt><dd>{{d.job.nextAttemptUtc | date:'mediumTime'}}</dd>}</dl>
     @if(d.job.error){<p class="warn">{{d.job.error}}</p>}
     @if(d.job.status==='Completed'){<a class="primary download" [href]="'/api/jobs/'+d.job.id+'/download'">Download CSV ↓</a>}
     @if(d.job.status==='Queued'||d.job.status==='RetryScheduled'){<button class="secondary danger" [disabled]="busy()" (click)="cancel(d.job.id)">Cancel queued job</button>}
     <h3>Execution history</h3>
     @for(e of d.events;track $index){<div class="event"><span class="dot"></span><div><b>{{e.state}}</b><small>{{e.createdUtc|date:'mediumTime'}} · {{e.message}}</small></div></div>}
    } @else {<div class="empty">Select a job to inspect its attempts and result.</div>}
   </section>
  </div>
  <footer><b>ReportForge</b> · local portfolio demo · no real customer data or external services · single API process</footer>
 </main>`
})
class App implements OnInit,OnDestroy {
 jobs=signal<Job[]>([]); detail=signal<Detail|null>(null); selectedId=signal<string|null>(null);
 month=signal('2026-12'); region=signal('South'); fault=signal('None'); regions=['All','North','South','West','East'];
 connected=signal(false); error=signal(''); notice=signal(''); busy=signal(false); lastRequest=signal<Create|null>(null);
 prompt=signal(''); assistantBusy=signal(false); assistantError=signal(''); assistantResult=signal<AssistantResponse|null>(null); draft=signal<Create|null>(null);
 private timer:ReturnType<typeof setInterval>|undefined; private polling=false;
 metrics=computed(()=>{const j=this.jobs(); return [
 {label:'QUEUED',count:j.filter(x=>x.status==='Queued'||x.status==='RetryScheduled').length,caption:'Waiting or scheduled'},
 {label:'RUNNING',count:j.filter(x=>x.status==='Running').length,caption:'Active worker'},
 {label:'COMPLETED',count:j.filter(x=>x.status==='Completed').length,caption:'Reports ready'},
 {label:'TERMINAL',count:j.filter(x=>x.status==='Failed'||x.status==='Cancelled').length,caption:'Failed or cancelled'}]});
 ngOnInit(){void this.refresh();this.timer=setInterval(()=>void this.refresh(),900);}
 ngOnDestroy(){if(this.timer)clearInterval(this.timer);}
 private async api<T>(path:string,options?:RequestInit):Promise<T>{const res=await fetch('/api'+path,options);const body=await res.json();if(!res.ok)throw new Error(body.error||'Request failed');return body as T;}
 async refresh(){if(this.polling)return;this.polling=true;try{const list=await this.api<Job[]>('/jobs');this.connected.set(true);this.jobs.set(list);if(!this.selectedId()&&list.length)this.selectedId.set(list[0].id);let id=this.selectedId();if(id){const d=await this.api<Detail>('/jobs/'+id);if(this.selectedId()===id)this.detail.set(d);}}catch(e){this.connected.set(false);this.error.set(e instanceof Error?e.message:'API unavailable');}finally{this.polling=false;}}
 async select(id:string){this.selectedId.set(id);this.detail.set(null);try{const d=await this.api<Detail>('/jobs/'+id);if(this.selectedId()===id)this.detail.set(d);}catch(e){this.error.set(String(e));}}
 async enqueue(replay:boolean){if(this.busy())return;this.busy.set(true);this.notice.set('');this.error.set('');try{let req=replay?this.lastRequest():{requestKey:crypto.randomUUID(),month:this.month(),region:this.region(),faultMode:this.fault()};if(!req)return;if(!replay)this.lastRequest.set(req);const job=await this.api<Job>('/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(req)});this.notice.set(replay?'Replay returned job '+job.id.slice(0,8)+' (no duplicate).':'Accepted job '+job.id.slice(0,8)+'. Worker will process it in the background.');await this.select(job.id);await this.refresh();}catch(e){this.error.set(e instanceof Error?e.message:String(e));}finally{this.busy.set(false);}}
 async askAssistant(){
  if(this.assistantBusy() || !this.prompt().trim())return;
  this.assistantBusy.set(true);this.assistantError.set('');this.assistantResult.set(null);this.draft.set(null);
  try{
   const result=await this.api<AssistantResponse>('/assistant/ask',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:this.prompt().trim()})});
   this.assistantResult.set(result);
   if(result.kind==='draft'&&result.month&&result.region)this.draft.set({requestKey:crypto.randomUUID(),month:result.month,region:result.region,faultMode:'None'});
  }catch(e){this.assistantError.set(e instanceof Error?e.message:String(e));}
  finally{this.assistantBusy.set(false);}
 }
 async confirmDraft(){
  const req=this.draft();if(!req||this.busy()||this.assistantBusy())return;
  this.busy.set(true);this.assistantBusy.set(true);this.assistantError.set('');
  try{
   const job=await this.api<Job>('/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(req)});
   this.lastRequest.set(req);this.draft.set(null);
   this.assistantResult.set({kind:'status',tool:'draft_report',text:'Confirmed by you. Report queued via the existing API.',job});
   await this.select(job.id);await this.refresh();
  }catch(e){this.assistantError.set(e instanceof Error?e.message:String(e));}
  finally{this.busy.set(false);this.assistantBusy.set(false);}
 }
 async cancel(id:string){this.busy.set(true);this.error.set('');try{await this.api('/jobs/'+id+'/cancel',{method:'POST'});this.notice.set('Job cancelled.');await this.select(id);await this.refresh();}catch(e){this.error.set(e instanceof Error?e.message:String(e));}finally{this.busy.set(false);}}
}
bootstrapApplication(App).catch(console.error);
