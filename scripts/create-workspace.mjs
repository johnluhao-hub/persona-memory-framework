import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {verifyManifest, verifyPurity} from '../框架基线/verify-pure-baseline.mjs';

const root = path.resolve(import.meta.dirname, '..');
const destination = path.join(root, 'local');

function publicPath(rel) {
  if (rel === 'README.md') return 'docs/TECHNICAL-REFERENCE.md';
  if (rel.startsWith('库/') || (rel.startsWith('_状态/') && !/^_状态\/(tools|tests)\//.test(rel))) {
    return 'templates/' + rel;
  }
  return rel;
}

async function createWorkspace() {
  if (fs.existsSync(destination)) throw Error('local 已存在，请继续使用现有工作副本。');
  const staging = fs.mkdtempSync(path.join(root, '.local-setup-'));
  try {
    const manifest = fs.readFileSync(path.join(root, 'FILES.sha256'));
    for (const line of manifest.toString('utf8').trimEnd().split(/\r?\n/)) {
      const match = /^([0-9a-f]{64})  (.+)$/u.exec(line);
      if (!match) throw Error('校验清单含无效行');
      const [, digest, rel] = match;
      if (/[\\:\x00-\x1f]/u.test(rel) || rel.split('/').some(part => !part || part === '.' || part === '..')) {
        throw Error('校验清单含无效路径');
      }
      const bytes = fs.readFileSync(path.join(root, publicPath(rel)));
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('文件校验失败 ' + rel);
      const target = path.join(staging, rel);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, bytes, {flag: 'wx'});
    }
    fs.writeFileSync(path.join(staging, 'FILES.sha256'), manifest, {flag: 'wx'});
    for (const verify of [verifyManifest, verifyPurity]) {
      const result = await verify(staging);
      if (!result.ok) throw Error(result.errors.join('\n'));
    }
    fs.renameSync(staging, destination);
    console.log('工作副本已校验并建好。进入 local，按《交给目标机agent.md》填写人格卡并绑定。');
  } finally {
    if (fs.existsSync(staging)) fs.rmSync(staging, {recursive: true, force: true});
  }
}

try { await createWorkspace(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
