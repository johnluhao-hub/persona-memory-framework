import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
export const name='persona-runtime';
export const inject=['sessions','llm','agents'];
export async function apply(ctx,config){
  const {applyAdapter}=await import(pathToFileURL(path.join(config.root,'_状态/tools/runtime/dsh-adapter.mjs')).href);
  applyAdapter(ctx,{...config,createUserMessage});
}
