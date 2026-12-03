#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {atomic,hash,json,runtimeDir} from '../../_状态/tools/runtime/storage.mjs';

const MARK='// persona-runtime auxiliary usage accounting v1';
export function patchWidgetSource(source,{receiptPath}={}){
  if(source.includes(MARK))return source;
  const anchor='    // 会话销毁时清理残留聚合，避免内存泄漏';
  const eventTail='        tokens: Math.round(Number(ev.tokens) || 0),';
  if(source.split(anchor).length!==2||source.split(eventTail).length!==2)throw Error('widget source contract changed; no original file modified');
  const hook=`    ${MARK}
    disposers.push(ctx.on('persona-runtime/usage', (record) => {
      if (!record || record.schema !== 1 || record.provider !== 'deepseek-official' ||
          !['generation', 'review', 'compaction', 'session-title'].includes(record.kind) ||
          typeof record.id !== 'string' || !record.usage) return
      const u = record.usage
      if (![u.inputTokens, u.cacheReadTokens, u.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return
      const prior = readUsageLedger()
      if ((prior.events || []).some(e => e.streamId === record.id)) return
      const p = priceFor(record.model), off = isPeakTime(Math.floor(record.startedAt / 1000)) ? 1 : 0
      const cost = (u.inputTokens * p.miss[off] + u.cacheReadTokens * p.hit[off] + u.outputTokens * p.out[off]) / 1e6
      appendUsageEvent({ ts: record.finishedAt, model: record.model, cost,
        tokens: u.inputTokens + u.cacheReadTokens + u.outputTokens,
        source: 'persona-runtime', kind: record.kind, streamId: record.id })
    }))
${receiptPath?`    fs.writeFileSync(${JSON.stringify(receiptPath)}, JSON.stringify({at:new Date().toISOString(),pid:process.pid,version:1}))\n`:''}
`;
  return source.replace(anchor,hook+anchor).replace(eventTail,eventTail+"\n        ...(ev.streamId ? { streamId: ev.streamId, kind: ev.kind, source: ev.source } : {}),");
}
export function installUsageAccounting({root,profile}){
  const patch=path.join(profile,'cordis.patch.yml'),widget=path.join(profile,'node_modules/dsh-whale-widget/lib/index.js');
  const before=fs.readFileSync(patch,'utf8'),original=fs.readFileSync(widget,'utf8');
  const modified=patchWidgetSource(original,{receiptPath:path.join(runtimeDir(root),'usage-widget-loaded.json')});
  const version=hash(modified),moduleFile=path.join(path.dirname(widget),'persona-accounting-'+version+'.mjs');
  if(fs.existsSync(moduleFile)&&fs.readFileSync(moduleFile,'utf8')!==modified)throw Error('immutable widget accounting module changed');
  if(!fs.existsSync(moduleFile))atomic(moduleFile,modified);
  const smoke=spawnSync(process.execPath,['--input-type=module','-e',`const m=await import(${JSON.stringify(pathToFileURL(moduleFile).href)});if(typeof m.default?.apply!=='function')process.exit(1);`],{encoding:'utf8',windowsHide:true,timeout:15000});
  if(smoke.status!==0)throw Error('widget accounting import failed: '+smoke.stderr);
  const begin='# persona-usage-widget:begin',end='# persona-usage-widget:end';
  const block=[begin,'- id: dsh-whale-widget','  disabled: true','- insert:','    - id: persona-usage-widget-'+version.slice(0,12),
    '      name: '+JSON.stringify(pathToFileURL(moduleFile).href),end].join('\n');
  const pattern=/# persona-usage-widget:begin[\s\S]*?# persona-usage-widget:end/g;
  const next=before.includes(begin)?before.replace(pattern,block):before.trimEnd()+'\n\n'+block+'\n';
  const backup=path.join(runtimeDir(root),'installation','usage-'+new Date().toISOString().replace(/[:.]/g,'-'));
  atomic(path.join(backup,'cordis.patch.yml'),before);
  if(hash(fs.readFileSync(patch))!==hash(before))throw Error('profile changed concurrently; did not overwrite it');
  atomic(patch,next);
  const receipt={at:new Date().toISOString(),version,moduleFile,originalWidgetHash:hash(original),profile,backup,hostActivation:'pending',originalWidgetUnmodified:true};
  atomic(path.join(backup,'receipt.json'),json(receipt));return receipt;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),i=args.indexOf('--profile');
 try{console.log(json(installUsageAccounting({root:path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),profile:path.resolve(i<0?path.join(os.homedir(),'.dsh/profiles/web'):args[i+1])})));}
 catch(e){console.error(e.message);process.exitCode=1;}
}
