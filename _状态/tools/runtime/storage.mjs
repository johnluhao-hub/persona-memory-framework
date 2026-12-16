import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {readWorkspaces} from './workspaces.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const json = value => JSON.stringify(value, null, 2) + '\n';
export const readBytes = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
export const digest = value => value === null ? null : hash(value);
export function readJson(file, fallback) {
  if (!fs.existsSync(file)) return structuredClone(fallback);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const temp = file + '.' + randomUUID() + '.tmp';
  // A Windows reader can briefly hold the replace target open. Only retry the
  // replaceable status snapshot, never a journal, lock or business write.
  const transient=process.platform==='win32'&&path.basename(file)==='maintenance-state.json';
  const stamp=()=>{const s=fs.statSync(file,{bigint:true,throwIfNoEntry:false});return s?[s.ino,s.ctimeNs,s.mtimeNs,s.size].join(':'):null;};
  const initial=transient?stamp():null;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx'); fs.writeFileSync(fd, value); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    for(let attempt=0;;attempt++){
      try{fs.renameSync(temp,file);break;}
      catch(error){
        if(!transient||attempt>=3||!['EPERM','EACCES','EBUSY'].includes(error.code))throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15*(2**attempt));
        if(stamp()!==initial)throw error;
      }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
// Disallow symlink/junction escapes, including absent leaf paths.
export function inside(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes(':') || path.isAbsolute(relative)) throw Error('unsafe relative path');
  const base = fs.realpathSync(root), target = path.resolve(base, relative);
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('path escapes library');
  let cursor = base;
  for (const part of rel.split(path.sep)) {
    cursor = path.join(cursor, part);
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw Error('symlink/junction path rejected: '+relative);
  }
  return target;
}
export const runtimeDir = root => path.join(root, '_状态', '运行时');
export const configFile = root => path.join(root, '_状态', 'runtime-config.json');
export function config(root) {
  const c = readJson(configFile(root), null);
  if (!c || c.enabled !== true) return null;
  if (c.schema !== 1 || !/^[a-zA-Z0-9-]{16,80}$/.test(c.libraryId) || !Array.isArray(c.personaPresets) || !c.personaPresets.length) throw Error('invalid runtime identity');
  if(typeof c.workspaceRoot!=='string'||!path.isAbsolute(c.workspaceRoot)||typeof c.sessionsRoot!=='string'||!path.isAbsolute(c.sessionsRoot))throw Error('runtime paths must be absolute');
  return readWorkspaces(root,c);
}
