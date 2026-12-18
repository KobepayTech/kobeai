import {useEffect, useRef, useState} from "react";
import {quality, reconstruct, sample} from "./paperVision";
import type { TeacherAuth } from "./TeacherWorkspace";

export function Preview({blob}:{blob:Blob}) {
  const [url,setUrl]=useState("");
  useEffect(()=>{
    const next=URL.createObjectURL(blob);
    setUrl(next);
    return ()=>URL.revokeObjectURL(next);
  },[blob]);
  return url ? <img className="k9-frame" src={url} alt="Last captured still" /> : null;
}

export function CameraTools({auth, take, save, profile, pause}:{
  auth:TeacherAuth; take:()=>Promise<Blob|null>; save:(blob:Blob)=>Promise<void>;
  profile:string; pause:(value:boolean)=>void;
}) {
  const [mode,setMode]=useState("");
  const [parts,setParts]=useState<Blob[]>([]);
  const [photo,setPhoto]=useState<Blob|null>(null);
  const [question,setQuestion]=useState("");
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false);
  const [watching,setWatching]=useState(false);
  const [watchNote,setWatchNote]=useState("");
  const mic=useRef<{abort:()=>void}|null>(null);
  useEffect(()=>{
    if(!watching) return;
    let live=true, timer=0;
    const refresh=async()=>{
      if(document.hidden) {setWatching(false);return;}
      try {
        const image=await take();
        if(live && image) {
          setPhoto(image);
          setWatchNote("Latest photo · "+new Date().toLocaleTimeString());
        }
      } catch(e) {
        if(live) {setWatchNote(e instanceof Error?e.message:"Camera unavailable");setWatching(false);}
        return;
      }
      if(live) timer=window.setTimeout(refresh,2200);
    };
    void refresh();
    return ()=>{live=false;window.clearTimeout(timer);};
  },[watching,take]);
  function dictate() {
    type Recognition={start:()=>void;abort:()=>void;onresult:(e:{results:ArrayLike<ArrayLike<{transcript:string}>>})=>void;
      onerror:()=>void;lang:string};
    const host=window as Window & {SpeechRecognition?:new()=>Recognition;webkitSpeechRecognition?:new()=>Recognition};
    const Speech=host.SpeechRecognition??host.webkitSpeechRecognition;
    if(!Speech){setNotice("Voice input unavailable. Type the question here.");return;}
    mic.current?.abort();
    const rec=new Speech();
    mic.current=rec; rec.lang="en-US";
    rec.onresult=e=>{if(mic.current===rec) {setQuestion((e.results[0]?.[0]?.transcript??"").slice(0,350));setNotice("Review your question before sending.");}};
    rec.onerror=()=>{if(mic.current===rec)setNotice("Could not hear the question. Type it or try again.");};
    try {rec.start();setNotice("Listening for a question…");} catch {setNotice("Microphone unavailable.");}
  }
  const abort=useRef<AbortController|null>(null);
  useEffect(()=>()=>{mic.current?.abort(); abort.current?.abort(); pause(false);},[pause]);
  function reset(next:string) {
    abort.current?.abort();
    mic.current?.abort(); mic.current=null;
    setWatching(false); setWatchNote(""); setQuestion("");
    setBusy(false); setMode(next); setPhoto(null); setParts([]); setNotice(""); pause(!!next);
  }
  async function run(action:(signal:AbortSignal)=>Promise<void>) {
    if(busy) return;
    const controller=new AbortController();
    abort.current=controller; setBusy(true); setNotice("");
    try { await action(controller.signal); }
    catch(error) { if(!controller.signal.aborted) setNotice(error instanceof Error?error.message:"Try again."); }
    finally { if(!controller.signal.aborted) setBusy(false); }
  }
  async function capture(signal:AbortSignal) {
    const image=await take();
    signal.throwIfAborted();
    if(!image) throw new Error("Camera unavailable. Check the connection.");
    if(mode==="Scan page") {
      const next=[...parts,image];
      const joined=await reconstruct(next);
      signal.throwIfAborted();
      setPhoto(joined); setParts(next); setNotice("Check the joins, student and all four page edges before saving.");
    } else {
      setPhoto(image);
      if(mode==="Calibrate") {
        const bitmap=await createImageBitmap(image);
        const reading=sample(bitmap);
        bitmap.close();
        if(quality(reading)) throw new Error(quality(reading));
        localStorage.setItem(profile,String(reading.detail));
        setNotice("Focus reference saved for this camera. Check that the entire sheet is visible.");
      }
    }
  }
  async function ask(cancel:AbortSignal) {
    if(!photo || !question.trim()) return;
    const signal=AbortSignal.any([cancel,AbortSignal.timeout(90000)]);
    const base=auth.api_base+"/api/v1/teacher-lens/frame";
    const headers={authorization:"Bearer "+auth.token};
    const reply=await fetch(auth.api_base+"/api/v1/teacher-lens/scene",{method:"POST",signal,body:photo,headers:{...headers,
      "content-type":"image/jpeg","x-lens-mode":"scene","x-lens-question":encodeURIComponent(question.trim())}});
    if(!reply.ok) throw new Error("The school server could not accept this photo.");
    const id=(await reply.json()).request?.id;
    if(!id) throw new Error("No vision request received.");
    setNotice("Checking this photo…");
    while(!signal.aborted) {
      await new Promise(r=>setTimeout(r,1500));
      const result=await fetch(base+"/"+id,{signal,headers});
      if(!result.ok) throw new Error("Unable to check this photo.");
      const data=await result.json();
      if(data.kind!=="scene") throw new Error("Update the school server to use visual questions.");
      if(data.status==="pending"||data.status==="in_progress") continue;
      setNotice(data.response?.answer || "No answer available. Check the school vision model.");
      return;
    }
    signal.throwIfAborted();
  }
  return <section className="k9-tools">
    {!mode ? <div className="k9-row">{["Scan page","Calibrate","Ask about view"].map(m=>
      <button key={m} onClick={()=>reset(m)}>{m}</button>)}</div> :
    <div className="k9-modal" role="dialog" aria-label={mode}>
      <div className="k9-card">
        <div className="k9-row"><strong>{mode}</strong><button onClick={()=>reset("")}>Close</button></div>
        <p>{mode==="Calibrate"?"Place a printed A4 sheet at your usual reading distance.":
          mode==="Scan page"?"Start at the top. Move down the same page, overlapping half of each photo. Auto-capture is paused.":
          "Capture a still. Only send teaching material you can share with the school server."}</p>
        {mode==="Ask about view" && <>
          <button disabled={busy} onClick={()=>{setNotice("");setWatching(!watching);}}>
            {watching?"Freeze view":"Refresh view every few seconds"}</button>
          <p>{watchNote}</p>
        </>}
        {photo && <Preview blob={photo}/>}
        <p role="status">{notice}</p>
        <div className="k9-row">
          <button disabled={busy||watching||parts.length>=4} onClick={()=>run(capture)}>{parts.length?"Add lower view":photo?"Retake":"Capture view"}</button>
          {parts.length>0 && <button disabled={busy} onClick={()=>reset(mode)}>Restart</button>}
          {parts.length>1 && photo && <button disabled={busy} onClick={()=>run(async()=>{
            await save(photo); reset("");
          })}>Confirm full page</button>}
        </div>
        {mode==="Ask about view" && photo && <>
          <button disabled={busy} onClick={dictate}>Dictate question</button>
          <textarea maxLength={350} placeholder="What does this diagram show?" value={question} onChange={e=>setQuestion(e.target.value)}/>
          <button disabled={busy||watching||!question.trim()} onClick={()=>run(ask)}>Send photo and ask K9</button>
        </>}
      </div>
    </div>}
  </section>;
}
