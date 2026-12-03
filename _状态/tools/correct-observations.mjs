import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';
import {hash,json} from './runtime/storage.mjs';
import {correctObservations} from './runtime/maintenance-contract.mjs';
import {adaptation} from './runtime/domain.mjs';
import {commit} from './runtime/transaction.mjs';
export function applyObservationCorrection(root,request,{apply=false,fault}={}){
  const rf='_状态/运行时/reflections.json',af='_状态/适应层.md';
  const original=fs.readFileSync(path.join(root,rf)),originalAdapt=fs.readFileSync(path.join(root,af));
  const before=JSON.parse(original),after=correctObservations(before,request),changed=json(before)!==json(after);
  const result={applied:false,changed,key:request.key,from:before.patterns[request.key].status,to:after.patterns[request.key].status,corrections:request.items.length};
  if(!changed||!apply)return result;
  const id=commit(root,{key:'observation-correction:'+request.id,changes:{[rf]:json(after),[af]:adaptation(originalAdapt.toString('utf8'),after)},expected:{[rf]:hash(original),[af]:hash(originalAdapt)},fault});
  return {...result,applied:true,commitId:id};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2),value=k=>{const i=args.indexOf(k);if(i<0||!args[i+1]||args[i+1].startsWith('--'))throw Error('required '+k);return args[i+1];};
  try{console.log(json(applyObservationCorrection(path.resolve(value('--root')),JSON.parse(fs.readFileSync(value('--request'),'utf8')),{apply:args.includes('--apply')})));}
  catch(e){console.error(e.message);process.exitCode=1;}
}
