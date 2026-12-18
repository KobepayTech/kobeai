import {Preview} from "./CameraTools";
import {useEffect, useRef, useState} from "react";
import {teacherRequest, type TeacherAuth} from "./TeacherWorkspace";

type Topic={cohort:string;subject:string;topic:string;stage:string;entries?:number};
type Gap={subject:string;topic:string;seen:number;support:number;class_id:number|null;class_name?:string};
type Report={topics:Topic[];gaps:Gap[];canViewSchool:boolean};
type Props={auth:TeacherAuth;draft:(prompt:string,subject:string)=>void};
const empty={cohort:"",subject:"",topic:"",stage:"Planned"};
const stages=["Planned","Taught","Revisit","Mastered"];

export function Planning({auth,draft}:Props) {
  const [school,setSchool]=useState(false);
  const [report,setReport]=useState<Report|null>(null);
  const [version,setVersion]=useState(0);
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);
  const [form,setForm]=useState<Topic>(empty);
  const formRef=useRef<HTMLFormElement>(null);
  useEffect(()=>{
    const controller=new AbortController();
    setReport(null); setError("");
    teacherRequest<Report>(auth,"/teacher-lens/planning"+(school?"?scope=school":""),controller.signal)
      .then(data=>{if(!controller.signal.aborted)setReport(data);})
      .catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[school,version,auth]);
  async function save(){
    setSaving(true); setError("");
    try {
      await teacherRequest(auth,"/teacher-lens/planning",new AbortController().signal,form);
      setForm({...form,topic:"",stage:"Planned"}); setVersion(v=>v+1);
    } catch(e) {setError(e instanceof Error?e.message:"Could not save.");}
    finally {setSaving(false);}
  }
  return <article className="k9-card">
    <div className="k9-row"><h2>{school?"School overview":"Teaching plan"}</h2>
      {(school||report?.canViewSchool)&&<button onClick={()=>setSchool(!school)}>{school?"My classes":"School overview"}</button>}
    </div>
    {error&&<p role="alert">{error} <button onClick={()=>setVersion(v=>v+1)}>Retry</button></p>}
    {!report&&!error&&<p>Loading lessons…</p>}
    {report&&<>
      <h3>Topics to revisit</h3>
      <p>Students with at least one mistake out of those assessed in the last 30 days. {school?"Groups under five are hidden.":""}</p>
      {!report.gaps.some(g=>g.support>0)&&<p>No gaps recorded for the available topics.</p>}
      {report.gaps.filter(g=>g.support>0).map((g,i)=><details key={i}>
        <summary>{g.topic} · {g.support} of {g.seen}</summary>
        <p>{g.subject} · {g.class_name || (g.class_id?"Class "+g.class_id:"Practice")}</p>
        <button onClick={()=>draft("Draft tomorrow’s 20-minute revision lesson on "+g.topic+
          ". "+g.support+" of "+g.seen+" learners missed at least one question. Include a local example, a group task and three exit questions with a separate key.",g.subject)}>Plan tomorrow’s lesson</button>
      </details>)}
      <h3>Curriculum</h3>
      <p>{school?"Entries by class and stage":report.topics.filter(t=>t.stage==="Taught"||t.stage==="Mastered").length+" of "+report.topics.length+" topics taught or mastered"}</p>
      {!school&&<form ref={formRef} onSubmit={e=>{e.preventDefault();void save();}}>
        {(["cohort","subject","topic"] as const).map(key=><label key={key}>{key==="cohort"?"Class":key==="topic"?"Topic":"Subject"}
          <input required maxLength={key==="topic"?160:80} value={form[key]} onChange={e=>setForm({...form,[key]:e.target.value})}/></label>)}
        <select aria-label="Teaching stage" value={form.stage} onChange={e=>setForm({...form,stage:e.target.value})}>
          {stages.map(s=><option key={s}>{s}</option>)}
        </select>
        <button disabled={saving}>Save topic</button>
      </form>}
      {report.topics.map((t,i)=><details key={i}>
        <summary>{t.cohort} · {t.subject} · {school?t.entries:t.topic} · {t.stage}</summary>
        {!school&&<div className="k9-row">
          <button onClick={()=>{setForm(t);formRef.current?.scrollIntoView({block:"center"});}}>Update stage</button>
          <button onClick={()=>draft("Create a printable five-question assessment on "+t.topic+" for "+t.cohort+
            " with mixed difficulty and a separate marking key.",t.subject)}>Build exam</button>
          <button onClick={()=>draft("Draft a handover for a substitute teacher covering "+t.cohort+
            ". Topic: "+t.topic+". Current stage: "+t.stage+". Include a starter, activity and exit check.",t.subject)}>Substitute notes</button>
        </div>}
      </details>)}
    </>}
  </article>;
}

export function Screen({auth,initial=""}:{auth:TeacherAuth;initial?:string}) {
  const [editing,setEditing]=useState(false);
  const [content,setContent]=useState(initial);
  const [code,setCode]=useState("");
  const [slide,setSlide]=useState("");
  const [status,setStatus]=useState("");
  const [busy,setBusy]=useState(false);
  const display=useRef<HTMLDivElement>(null);
  useEffect(()=>{setContent(initial);setStatus("");},[initial]);
  async function send(open:boolean) {
    setBusy(true);setStatus("");
    try {
      const result=await teacherRequest<{content:string;code:string}>(auth,
        "/classroom/slide"+(open?"/open":""),new AbortController().signal,open?{code}:{content});
      if(open){setSlide(result.content);setCode("");}
      else setStatus("On the TV open K9 → Classroom → Open on TV. Enter "+result.code+" within five minutes. Single use.");
    } catch(e){setStatus(e instanceof Error?e.message:"Unable to open slide.");}
    finally{setBusy(false);}
  }
  return <section className="k9-card">
    <h3>Classroom TV</h3>
    {!initial&&<details open><summary>Open on TV</summary>
      <input placeholder="One-time code" maxLength={10} value={code} onChange={e=>setCode(e.target.value.trim())}/>
      <button disabled={busy||code.length!==10} onClick={()=>void send(true)}>Open on this screen</button>
    </details>}
    <details onToggle={event=>setEditing(event.currentTarget.open)}><summary>Prepare a slide</summary>
      {editing&&<>
      <p>Only include classroom material. Remove names, marks and answer keys before sharing.</p>
      <textarea rows={6} maxLength={5000} value={content} onChange={e=>{setContent(e.target.value);setStatus("");}}/>
      <div className="k9-row">
        <button disabled={!content.trim()} onClick={()=>setSlide(content)}>Present here</button>
        <button disabled={busy||!content.trim()||content.length>5000} onClick={()=>void send(false)}>Create TV code</button>
      </div>
      </>}
    </details>
    <p role="status">{status}</p>
    {slide&&<div className="k9-display" ref={display}>
      <div className="k9-row">
        <button onClick={()=>setSlide("")}>End presentation</button>
        {document.fullscreenEnabled&&<button onClick={()=>void display.current?.requestFullscreen().catch(()=>setStatus("Fullscreen unavailable"))}>Full screen</button>}
      </div>
      <p>{slide}</p>
    </div>}
  </section>;
}

type Entry={id:string;created_at:string;status:string;decision:string|null;assessment_title:string|null;score_percent:number|null};
export function History({auth}:{auth:TeacherAuth}) {
  const [entries,setEntries]=useState<Entry[]>([]);
  const [more,setMore]=useState(true);
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState("");
  const [image,setImage]=useState<Blob|null>(null);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  async function load(id?:string) {
    if(busy)return;
    const controller=new AbortController();
    flight.current=controller;setBusy(true);setProblem("");
    try {
      if(id) {
        const r=await fetch(auth.api_base+"/api/v1/teacher-lens/frame/"+id+"/image",
          {headers:{authorization:"Bearer "+auth.token},signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),cache:"no-store"});
        if(!r.ok) throw new Error("The original image is unavailable.");
        setImage(await r.blob());
      } else {
        const cursor=entries[entries.length-1]?.id;
        const result=await teacherRequest<{entries:Entry[];more:boolean}>(auth,"/teacher-lens/history"+(cursor?"?before="+cursor:""),controller.signal);
        setEntries([...entries,...result.entries]);setMore(result.more);
      }
    }catch(e){if(!controller.signal.aborted)setProblem(e instanceof Error?e.message:"Try again.");}
    finally{setBusy(false);}
  }
  return <details className="k9-card" onToggle={e=>{if(e.currentTarget.open&&!entries.length)void load();}}>
    <summary>Paper history and original photos</summary>
    {entries.map(r=><div className="k9-row" key={r.id}>
      <p>{r.assessment_title || "Paper #"+r.id} · {new Date(r.created_at).toLocaleString()}<br/>
        {r.decision || (r.status==="completed"?"Read · no decision":r.status)} {r.score_percent!=null?r.score_percent+"%":""}</p>
      <button disabled={busy} onClick={()=>void load(r.id)}>View photo</button>
    </div>)}
    {problem&&<p role="alert">{problem}</p>}
    {more?<button disabled={busy} onClick={()=>void load()}>{busy?"Loading…":"Load older papers"}</button>:
      !entries.length&&<p>No papers on the server.</p>}
    {image&&<div role="dialog" className="k9-modal">
      <button onClick={()=>setImage(null)}>Close photo</button><Preview blob={image}/>
    </div>}
  </details>;
}
