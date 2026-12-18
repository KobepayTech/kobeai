// node --experimental-strip-types --test scripts/tests/k9-teaching.test.mjs
import {test} from "node:test";
import assert from "node:assert/strict";
import {alignment,quality,difference} from "../../artifacts/teacher-lens/src/paperVision.ts";
import {checkMarks} from "../../artifacts/api-server/src/lib/check-marks.ts";

function sheet(seed, offset=0, repeat=0) {
  const pixels=new Uint8Array(128*144);
  let light=0;
  for(let i=0;i<pixels.length;i++) {
    const row=Math.floor(i/128)+offset;
    const y=repeat?row%repeat:row;
    const t=Math.sin((y*128+i%128)*seed)*43758.5453;
    const pattern=(t-Math.floor(t))*500;
    light+=pixels[i]=y%9<4 && pattern>230?30:245;
  }
  return {pixels,light:light/pixels.length,detail:25};
}

test("vertical scroll matches only the same page",()=>{
  const upper=sheet(43);
  for(const offset of [30,58,83])assert.equal(alignment(upper,sheet(43,offset)).y,offset/144);
  assert.throws(()=>alignment(upper,sheet(21,60)),/reliable overlap/);
  assert.throws(()=>alignment(sheet(21,0,18),sheet(21,36,18)),/reliable overlap/);
});
test("dark, washed out, soft and unchanged frames",()=>{
  const frame=sheet(17);
  assert.equal(quality(frame),"");
  assert.ok(quality({...frame,light:32}));
  assert.ok(quality({...frame,light:254}));
  assert.ok(quality({...frame,detail:4},25));
  assert.equal(difference(frame,frame),0);
  assert.ok(difference(frame,sheet(39))>0.06);
});
test("question bounds, paper sum and missing evidence",()=>{
  const item=(marks_awarded,marks_possible)=>({marks_awarded,marks_possible});
  const rows=[item(2,3),item(1,2)];
  assert.equal(checkMarks(rows,3,5),null);
  assert.ok(checkMarks(rows,4,5));
  assert.ok(checkMarks(rows,3,6));
  assert.ok(checkMarks([item(4,3)],4,5));
  assert.ok(checkMarks([item(-1,2)],1,2));
  assert.ok(checkMarks([item(NaN,2)],1,2));
  assert.equal(checkMarks([item(0,1)],0,1),null);
  assert.equal(checkMarks([],4,5),null);
  assert.ok(checkMarks([],6,5));
});
