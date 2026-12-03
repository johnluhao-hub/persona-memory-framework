import {zstdDecompressSync} from 'node:zlib';
const MAGIC=Buffer.from([0x28,0xb5,0x2f,0xfd]);
// Zstandard frame header and block boundaries, per the upstream format spec.
// Node's decompressor can consume an incomplete next magic without reporting it.
// Parse lengths first so trailing bytes cannot masquerade as a durable source.
function frameEnd(buf,start){
  const need=end=>{if(end>buf.length)throw Error('incomplete zstd frame');};
  need(start+5);if(!buf.subarray(start,start+4).equals(MAGIC))throw Error('invalid frame magic');
  const descriptor=buf[start+4],single=!!(descriptor&32),flag=descriptor>>>6;
  if(descriptor&8)throw Error('reserved frame header bit');
  let pos=start+5+(single?0:1)+[0,1,2,4][descriptor&3]+(flag?2**flag:single?1:0);need(pos);
  for(;;){
    need(pos+3);const block=buf.readUIntLE(pos,3),kind=(block>>>1)&3;pos+=3;
    if(kind===3)throw Error('reserved block type');
    pos+=kind===1?1:block>>>3;need(pos);
    if(block&1)break;
  }
  if(descriptor&4)pos+=4;need(pos);return pos;
}
export function decodeFrames(buf,{maxDecodedBytes}={}){
  const first=buf.indexOf(MAGIC),parts=[],failedFrames=[];let decodedBytes=0,pos=first,frames=0;
  const leadingGarbage=first>0;
  while(pos>=0&&pos<buf.length){
    const k=frames++;let end;
    try{
      end=frameEnd(buf,pos);
      const remaining=maxDecodedBytes===undefined?undefined:maxDecodedBytes-decodedBytes;
      if(remaining!==undefined&&remaining<=0)throw Object.assign(Error('decoded source exceeds byte limit'),{code:'SOURCE_LIMIT'});
      const part=zstdDecompressSync(buf.subarray(pos,end),remaining===undefined?{}:{maxOutputLength:remaining});
      decodedBytes+=part.length;parts.push(part);
    }catch(error){if(maxDecodedBytes!==undefined&&(error.code==='ERR_BUFFER_TOO_LARGE'||error.code==='SOURCE_LIMIT'))throw Object.assign(Error('decoded source exceeds byte limit'),{code:'SOURCE_LIMIT'});failedFrames.push(k);}
    pos=end??buf.indexOf(MAGIC,pos+4);
  }
  const failed=failedFrames.length,complete=frames>0&&!failed&&!leadingGarbage;
  const reason=!frames?'no-zstd-frame':leadingGarbage?'leading-bytes-before-first-frame: '+first:failed?'frame-decompress-failed':null;
  return {text:Buffer.concat(parts).toString('utf8'),frames,failed,failedFrames,leadingGarbage,complete,valid:complete,reason};
}
export function splitCompleteLines(text){
  const lines=[],segments=text.split('\n'),tail=segments.pop();
  for(const line of segments)if(line.length)lines.push(line);
  let incomplete=false;
  if(tail!==undefined&&tail!==''){try{JSON.parse(tail);lines.push(tail);}catch{incomplete=true;}}
  return {lines,incomplete};
}
