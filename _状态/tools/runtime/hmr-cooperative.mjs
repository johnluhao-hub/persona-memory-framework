// Local compatibility adapter for the observed DSH HMR methods. Never edits the
// SDK, removes a watched file, skips a comparison or bypasses runExclusive.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
const digest=s=>createHash('sha256').update(s).digest('hex');
const PIN=Object.freeze({contained:'76931cea2e174e84d65f214f2f4146b523a6da4d282f9ad10699a246fb308f6d',profileModules:'89246d63d482cb102de18594fee5bc9f44cd9707555c6d5874acf7d67f5baa6c'});
const KEY=Symbol.for('dsh-persona-hmr-cooperative/v1');
const yieldIO=()=>new Promise(resolve=>setImmediate(resolve));

export function moduleSelector(){
  const paths=new Map();let lastKey=null,lastRoots=[];
  return (urls,roots)=>{
    const key=JSON.stringify(roots);
    if(key!==lastKey){
      const sorted=[...new Set(roots)].sort();lastRoots=[];
      for(const root of sorted)if(!lastRoots.length||!root.startsWith(lastRoots.at(-1)))lastRoots.push(root);
      lastKey=key;
    }
    if(paths.size>100000)paths.clear();
    const result=[];
    for(const url of urls){
      if(!url.startsWith('file:'))continue;
      let filename=paths.get(url);if(filename===undefined){filename=fileURLToPath(url);paths.set(url,filename);}
      let lo=0,hi=lastRoots.length;
      while(lo<hi){const mid=(lo+hi)>>>1;if(lastRoots[mid]<=filename)lo=mid+1;else hi=mid;}
      if(lo&&filename.startsWith(lastRoots[lo-1]))result.push(url);
    }
    return result;
  };
}

export function installCooperativeHmr(service,{pins=PIN,yieldStep=yieldIO}={}){
  let proto=service;
  while(proto&&!Object.hasOwn(proto,'contained'))proto=Object.getPrototypeOf(proto);
  if(!proto||typeof proto.contained!=='function'||typeof proto.profileModules!=='function')return {status:'unsupported',reason:'HMR methods unavailable',dispose(){}};
  let state=proto[KEY];
  if(state){
    if(Object.keys(PIN).some(k=>state.actual[k]!==pins[k]))return {status:'unsupported',reason:'Existing HMR compatibility has different fingerprints',dispose(){}};
    if(proto.contained!==state.contained||proto.profileModules!==state.profileModules)return {status:'unsupported',reason:'HMR methods changed after compatibility installation',dispose(){}};
    state.references++;
  }else{
    const originals={contained:proto.contained,profileModules:proto.profileModules};
    const actual=Object.fromEntries(Object.entries(originals).map(([k,fn])=>[k,digest(fn.toString())]));
    if(Object.keys(PIN).some(k=>actual[k]!==pins[k]))return {status:'unsupported',reason:'HMR method fingerprints differ; original methods retained',actual,dispose(){}};
    const select=moduleSelector();
    state={references:1,originals,actual,
      async contained(step,operation,fallback){
        await yieldStep();const result=await originals.contained.call(this,step,operation,fallback);await yieldStep();return result;
      },
      profileModules(roots){return select(this.loadedUrls(),roots);}};
    proto[KEY]=state;proto.contained=state.contained;proto.profileModules=state.profileModules;
  }
  let disposed=false;
  return {status:'patched',actual:state.actual,dispose(){
    if(disposed)return;disposed=true;if(--state.references)return;
    if(proto.contained===state.contained)proto.contained=state.originals.contained;
    if(proto.profileModules===state.profileModules)proto.profileModules=state.originals.profileModules;
    if(proto[KEY]===state)delete proto[KEY];
  }};
}

export const name='persona-hmr-cooperative';
export const inject=['hmr'];
export function apply(ctx,{root}={}){
  const service=ctx.get?.('hmr')??ctx.hmr,result=installCooperativeHmr(service);
  const receipt={at:new Date().toISOString(),pid:process.pid,status:result.status,reason:result.reason??null,methods:result.actual??null,moduleUrl:import.meta.url};
  const file=root?path.join(root,'_状态/运行时/hmr-cooperative-loaded.json'):null;
  if(file){try{fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(receipt,null,2)+'\n');fs.renameSync(temp,file);}catch{}}
  if(result.status!=='patched'){try{ctx.logger?.warn?.('HMR compatibility inactive: '+result.reason);}catch{}}
  if(typeof ctx.effect==='function')ctx.effect(()=>()=>result.dispose(),'persona-hmr-cooperative resources');
  else ctx.on('dispose',()=>result.dispose());
}
