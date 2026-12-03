import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {atomic,hash,json,inside} from './storage.mjs';
import {CODE_FILES} from './code-manifest.mjs';

// Explicit code-only dependency closure. No config, source logs or library data.
const FILES=CODE_FILES;

export function buildRelease(root,destination){
  const files=FILES.map(name=>({name,bytes:fs.readFileSync(inside(root,'_状态/tools/'+name))}));
  const manifest=Object.fromEntries(files.map(f=>[f.name,hash(f.bytes)])),version=hash(json(manifest));
  const release=path.join(destination,'releases',version);
  for(const f of files){
    const target=path.join(release,'_状态/tools',f.name);
    if(fs.existsSync(target)){if(hash(fs.readFileSync(target))!==manifest[f.name])throw Error('installed immutable code modified: '+f.name);}
    else atomic(target,f.bytes);
  }
  atomic(path.join(release,'CODE.json'),json({version,files:manifest}));
  // Every transitive relative import now has a new URL, including mutex.ps1.
  // Re-importing only the top adapter with ?v=... would leave old dependencies.
  const entry=path.join(destination,'entry-'+version+'.mjs');
  const code="import {createUserMessage} from '@deepseek-ai/dsh-llm';\n"+
    "import {applyAdapter} from './releases/"+version+"/_状态/tools/runtime/dsh-adapter.mjs';\n"+
    "export const name='persona-runtime';\nexport const inject=['sessions','llm','agents'];\n"+
    "export function apply(ctx,config){return applyAdapter(ctx,{...config,createUserMessage});}\n";
  if(fs.existsSync(entry)&&fs.readFileSync(entry,'utf8')!==code)throw Error('installed immutable entry modified');
  if(!fs.existsSync(entry))atomic(entry,code);
  return {version,release,entry,url:pathToFileURL(entry).href,moduleUrl:pathToFileURL(path.join(release,'_状态/tools/runtime/dsh-adapter.mjs')).href};
}
