import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {validatePeer,jpegNames,onlyNew,inspectImage,importNewPhoto,getBytes} from './heycyan-photo-probe.mjs';

// Marker-shaped fixture exercises dimensions; not an optical quality test.
function fixture(width,height) {
  const bytes=Buffer.from('ffd8ffc0000b080000000001011100ffda0008010100003f00a1b2ffd9','hex');
  bytes.writeUInt16BE(height,7);
  bytes.writeUInt16BE(width,9);
  return bytes;
}

test('Windows link requires a selected local address, distinct same-link private peer', () => {
  const n={link:[{address:'192.168.49.1', netmask:'255.255.255.0',family:'IPv4',internal:false}]};
  assert.deepEqual(validatePeer('192.168.49.206','192.168.49.1',n),{hostname:'192.168.49.206',localAddress:'192.168.49.1',port:80});
  for (const bad of ['8.8.8.8','127.0.0.1','192.168.50.1','192.168.49.1','192.168.49.0','192.168.49.255','test.lan']) assert.throws(()=>validatePeer(bad,'192.168.49.1',n));
  assert.throws(()=>validatePeer('192.168.49.206','192.168.49.2',n));
});

test('manifest ignores other media and unsafe names, refuses ambiguous capture', () => {
  const parsed=jpegNames(Buffer.from('old.jpg\r\n../bad.jpg\nskip.mp4\nhttps://other/none.jpg\nnew.JPG\nnew.JPG'));
  assert.deepEqual([...parsed],['old.jpg','new.JPG']);
  assert.equal(onlyNew(new Set(['old.jpg']),parsed),'new.JPG');
  assert.throws(()=>onlyNew(new Set(),parsed),/More than one/);
});

test('rejects thumbnails and broken JPEGs', () => {
  assert.deepEqual(inspectImage(fixture(1920,1080)),{width:1920,height:1080});
  assert.throws(()=>inspectImage(fixture(240,160)),/full-size JPEG/);
  assert.throws(()=>inspectImage(fixture(1920,1080).subarray(0,-1)),/full-size JPEG/);
});

test('downloads only the new image over real HTTP; rejects redirect and oversize', async () => {
  const paths=[];
  const image=fixture(1920,1080);
  const server=createServer((req,res)=>{
    paths.push(req.url);
    if(req.url==='/files/media.config') res.end('old.jpg\nnew.jpg\nkeep.mp4\n');
    else if(req.url==='/files/new.jpg') res.end(image);
    else if(req.url==='/redirect') { res.statusCode=302;res.setHeader('Location','/not-requested');res.end(); }
    else if(req.url==='/large') { res.write('123456');res.end('7890'); }
    else { res.statusCode=404;res.end(); }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const dest={hostname:'127.0.0.1',localAddress:'127.0.0.1',port:server.address().port};
    const photo=await importNewPhoto(dest,new Set(['old.jpg']));
    assert.deepEqual(photo,{data:image,width:1920,height:1080});
    await assert.rejects(getBytes(dest,'/redirect',1024),/HTTP 302/);
    await assert.rejects(getBytes(dest,'/large',4),/size limit|interrupted/);
    assert.deepEqual(paths,['/files/media.config','/files/new.jpg','/redirect','/large']);
  } finally {
    await new Promise((r)=>server.close(r));
  }
});
