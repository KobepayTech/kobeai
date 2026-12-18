// Page scans stay in memory until the teacher approves the composite.
export type Sample = { pixels: Uint8Array; light: number; detail: number };
const W = 128, H = 144;
export function sample(image: CanvasImageSource): Sample {
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0, W, H);
  const data = context.getImageData(0, 0, W, H).data;
  const pixels = new Uint8Array(W * H);
  let sum = 0, detail = 0;
  for (let i = 0; i < pixels.length; i++) {
    const j = 4 * i;
    const value = (data[j] + 2 * data[j + 1] + data[j + 2]) >> 2;
    sum += pixels[i] = value;
    if (i >= W && i % W) detail += Math.abs(value - pixels[i-W]) + Math.abs(value - pixels[i-1]);
  }
  return { pixels, light: sum / pixels.length, detail: detail / pixels.length };
}
export function quality(s: Sample, reference = 0) {
  if (s.light < 50) return "More light needed";
  if (s.light > 251) return "Check glare or blank page";
  if (s.detail < Math.max(3, reference * 0.32)) return "Too little detail. Hold still and check focus.";
  return "";
}
export function difference(a: Sample, b: Sample) {
  let changed = 0;
  for (let i = 0; i < a.pixels.length; i++)
    if (Math.abs(a.pixels[i] - b.pixels[i] - a.light + b.light) > 22) changed++;
  return changed / a.pixels.length;
}
// Normalized cross-correlation, rejecting low texture and repeated lines.
// Only vertical sweeps with a small sideways drift are supported.
export function alignment(a: Sample, b: Sample) {
  const candidates = [];
  for (let dy = 18; dy <= 100; dy++) {
    let best = { dx: 0, dy, score: -1 };
    for (let dx = -9; dx <= 9; dx++) {
      let sx=0, sy=0, xx=0, yy=0, xy=0, count=0;
      for (let y=0; y<H-dy; y++) for (let x=10; x<W-10; x+=2) {
        const p=a.pixels[(y+dy)*W+x+dx], q=b.pixels[y*W+x];
        sx+=p; sy+=q; xx+=p*p; yy+=q*q; xy+=p*q; count++;
      }
      const vx=xx-sx*sx/count, vy=yy-sy*sy/count;
      if (Math.min(vx,vy) < 45*count) continue;
      const score=(xy-sx*sy/count)/Math.sqrt(vx*vy);
      if (score>best.score) best={ dx,dy,score };
    }
    candidates.push(best);
  }
  candidates.sort((a,b)=>b.score-a.score);
  const fit=candidates[0];
  if (fit.score<0.70 || candidates.some(c=>Math.abs(c.dy-fit.dy)>3 && c.score>fit.score-0.08))
    throw new Error("No reliable overlap. Keep the same angle and repeat about half the previous section.");
  return { x: fit.dx/W, y: fit.dy/H };
}
export async function reconstruct(parts: Blob[]) {
  if (!parts.length || parts.length>4) throw new Error("Use one to four views of one page.");
  const images: ImageBitmap[] = [];
  try {
    const positions = [{ x:0, y:0 }];
    let previous: Sample | undefined;
    for (const blob of parts) {
      const bitmap = await createImageBitmap(blob);
      images.push(bitmap);
      if (bitmap.width !== images[0].width || bitmap.height !== images[0].height)
        throw new Error("Camera size changed. Restart this page.");
      const current=sample(bitmap);
      if (quality(current)) throw new Error(quality(current));
      if (previous) {
        const delta=alignment(previous,current), last=positions[positions.length-1];
        positions.push({ x:last.x+delta.x*bitmap.width, y:last.y+delta.y*bitmap.height });
      }
      previous=current;
    }
    const left=Math.min(...positions.map(p=>p.x));
    const width=images[0].width+Math.max(...positions.map(p=>p.x))-left;
    const height=images[0].height+positions[positions.length-1].y;
    const scale=Math.min(1,4096/height,2400/width);
    const canvas=document.createElement("canvas");
    canvas.width=Math.ceil(width*scale); canvas.height=Math.ceil(height*scale);
    const ctx=canvas.getContext("2d")!;
    ctx.fillStyle="white"; ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.scale(scale,scale);
    images.forEach((im,i)=>ctx.drawImage(im,Math.round(positions[i].x-left),Math.round(positions[i].y)));
    return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(
      b=>b && b.size<6*1024*1024 ? resolve(b) : reject(new Error("Page too large. Try fewer views.")), "image/jpeg",0.92));
  } finally { images.forEach(im=>im.close()); }
}
