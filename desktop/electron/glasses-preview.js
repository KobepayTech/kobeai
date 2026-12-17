'use strict';

// Lightweight illustration of the V03 Pro. All geometry and rendering stay on-device.
(() => {
  const canvas = document.getElementById('glasses-preview');
  const pause = document.getElementById('rotation-toggle');
  const slider = document.getElementById('glasses-angle');
  if (!canvas || !pause || !slider) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  let playing = !media.matches, yaw = -.26, elapsed = 0, last = 0, drag = null, drawId = 0;
  const faces = [];
  const face = (p, color, stroke = null) => faces.push({ p, color, stroke });
  const outline = (cx, cy, rx, ry, z) => Array.from({length:36}, (_,i) => {
    const a=i*Math.PI/18, c=Math.cos(a), s=Math.sin(a);
    return [cx+rx*Math.sign(c)*Math.abs(c)**.63,cy+ry*Math.sign(s)*Math.abs(s)**.72,z];
  });
  function strip(a,b,color) {
    for(let i=0;i<a.length;i++){
      const j=(i+1)%a.length;face([a[i],a[j],b[j],b[i]],color);
    }
  }
  function lens(cx) {
    const outer=outline(cx,1,56,39,3), back=outline(cx,1,56,39,-7);
    const inner=outline(cx,1,43,30,5);
    strip(outer,back,'#171e20'); strip(inner,outer,'#263135');
    face(inner,'rgba(119,161,167,.30)','#506367');
    face(outline(cx,1,55,38,-7),'rgba(19,31,30,.10)');
    face([[cx-37,-19,5.4],[cx+17,-24,5.4],[cx+37,-20,5.4],
      [cx-24,-8,5.4]],'rgba(221,252,243,.16)');
  }
  lens(-63); lens(63);
  face([[-14,-16,4],[-10,-20,4],[10,-20,4],[14,-16,4],[13,-7,4],[6,-12,4],[-6,-12,4],[-13,-7,4]],'#253035');
  face([[-13,-17,5],[-9,-20,5],[9,-20,5],[13,-17,5]],'#63706f');
  function arm(sign) {
    const p=[[118,-25,-5],[126,-24,-22],[122,-24,-103],[109,-14,-132],[102,4,-149]];
    const q=p.map(([x,y,z],n)=>[x-(n<2?12:8),y+(n<2?13:9),z]);
    for(let i=0;i<p.length-1;i++){
      const f=([x,y,z])=>[x*sign,y,z];
      face([p[i],p[i+1],q[i+1],q[i]].map(f),'#242f31','#172023');
      face([p[i],p[i+1],[p[i+1][0]-5,p[i+1][1]-2,p[i+1][2]],[p[i][0]-5,p[i][1]-2,p[i][2]]].map(f),'#586664');
    }
  }
  arm(-1); arm(1);
  const dot = (x,y,r,z,c)=>face(outline(x,y,r,r,z),c);
  dot(-104,-22,8,8,'#151a1d'); dot(-104,-22,5.6,8.5,'#263547');
  dot(-105,-23,2.5,9,'#4b7890'); dot(-106,-24,1.35,9.5,'#a1dee3');
  dot(104,-22,5,8,'#60706d');
  function paint() {
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if (!w||!h) return;
    const d=Math.min(window.devicePixelRatio||1,2);
    if(canvas.width!==Math.round(w*d)||canvas.height!==Math.round(h*d)) {
      canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
    }
    ctx.setTransform(d,0,0,d,0,0);ctx.clearRect(0,0,w,h);
    const scale=Math.min(w/390,h/150), cc=Math.cos(yaw), ss=Math.sin(yaw);
    function project([x,y,z]) {
      const rx=x*cc+z*ss, rz=z*cc-x*ss;
      const ry=y*.982+rz*.19, depth=rz*.982-y*.19;
      const q=480/(480-depth);
      return [w*.5+rx*q*scale, h*.46+ry*q*scale,depth];
    }
    ctx.fillStyle='rgba(21,50,40,.11)';
    ctx.beginPath();ctx.ellipse(w*.5,h*.82,Math.min(w*.32,155),h*.045,0,0,Math.PI*2);ctx.fill();
    const list=faces.map(f=>{const pts=f.p.map(project);return {...f,pts,z:pts.reduce((t,v)=>t+v[2],0)/pts.length};});
    list.sort((a,b)=>a.z-b.z);
    for(const f of list){
      ctx.beginPath(); f.pts.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();
      ctx.fillStyle=f.color;ctx.fill();if(f.stroke){ctx.lineWidth=Math.max(.8,scale);ctx.strokeStyle=f.stroke;ctx.stroke();}
    }
  }
  function tick(t) {
    drawId=0;
    if(playing&&!drag){
      elapsed += last ? Math.min(t-last,80) : 0;
      yaw=-.25+Math.sin(elapsed/1680)*.77;
      slider.value=String(Math.round(yaw*180/Math.PI));
      drawId=requestAnimationFrame(tick);
    }
    last=t;paint();
  }
  function flip(on) {
    playing=on;last=0;
    pause.textContent=on?'Pause rotation':'Play rotation';
    pause.setAttribute('aria-pressed',String(!on));
    if(!on&&drawId){cancelAnimationFrame(drawId);drawId=0;}
    if(on&&!drawId)drawId=requestAnimationFrame(tick);
  }
  pause.addEventListener('click',()=>flip(!playing));
  media.addEventListener('change',e=>{if(e.matches)flip(false);});
  slider.addEventListener('input',()=>{flip(false);yaw=Number(slider.value)*Math.PI/180;paint();});
  canvas.addEventListener('pointerdown',e=>{flip(false);drag={id:e.pointerId,x:e.clientX,yaw};canvas.setPointerCapture(e.pointerId);});
  canvas.addEventListener('pointermove',e=>{if(!drag||e.pointerId!==drag.id)return;yaw=Math.max(-Math.PI,Math.min(Math.PI,drag.yaw+(e.clientX-drag.x)*.012));slider.value=String(Math.round(yaw*180/Math.PI));paint();});
  function release(e){if(drag?.id===e.pointerId)drag=null;}
  canvas.addEventListener('pointerup',release);canvas.addEventListener('pointercancel',release);canvas.addEventListener('lostpointercapture',release);
  new ResizeObserver(paint).observe(canvas);flip(playing);paint();
})();
