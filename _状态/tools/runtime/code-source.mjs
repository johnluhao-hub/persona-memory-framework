import fs from 'node:fs';
import path from 'node:path';
import {config,hash,inside} from './storage.mjs';

// A channel owns its data, while the registered parent owns shared code. Never
// infer that relationship merely from a module URL or an arbitrary receipt path.
export function codeSourceRoot(root,loaded={},read=file=>JSON.parse(fs.readFileSync(file,'utf8'))){
  const local=fs.realpathSync(root);
  if(loaded.codeRoot===undefined)return local; // Historical self-contained loads.
  if(typeof loaded.codeRoot!=='string'||!path.isAbsolute(loaded.codeRoot))throw Error('invalid code source root');
  const source=fs.realpathSync(loaded.codeRoot);
  if(source===local)return local;
  const child=config(local),parent=config(source);
  if(!child?.qqChannel||!parent||parent.qqChannel)throw Error('shared code requires a registered QQ child and owner');
  const registry=read(inside(source,'_状态/运行时/qq-channels.json'));
  if(registry.schema!==1||registry.ownerLibraryId!==parent.libraryId||!Array.isArray(registry.libraries)||
    !registry.libraries.some(row=>row.libraryId===child.libraryId&&row.scopeHash===hash(child.qqChannel.key)&&
      typeof row.root==='string'&&path.isAbsolute(row.root)&&fs.realpathSync(row.root)===local))throw Error('shared code source is not authorized for this library');
  return source;
}
