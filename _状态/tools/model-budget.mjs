import path from 'node:path';import {fileURLToPath} from 'node:url';
import {initializeSpendGate,spendStatus,setSpendGateEnabled} from './runtime/model-spend-gate.mjs';
export function budgetCommand(args){const [action,...rest]=args,opts={};for(let i=0;i<rest.length;i+=2){if(!['--root','--campaign','--author','--reason','--calls','--cny'].includes(rest[i])||!rest[i+1]||Object.hasOwn(opts,rest[i]))throw Error('invalid budget arguments');opts[rest[i]]=rest[i+1];}
 const root=opts['--root'];if(!root||!path.isAbsolute(root))throw Error('explicit absolute shared budget root required');
 if(action==='status')return spendStatus(root);
 const auth={author:opts['--author'],reason:opts['--reason']};
 if(action==='init')return initializeSpendGate(root,{...auth,campaignId:opts['--campaign'],maxCalls:opts['--calls']===undefined?12:Number(opts['--calls']),maxCny:opts['--cny']===undefined?.5:Number(opts['--cny']),enabled:false});
 if(action==='enable'||action==='pause')return setSpendGateEnabled(root,{...auth,enabled:action==='enable'});
 throw Error('use init/status/enable/pause; init is always disabled');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{console.log(JSON.stringify(budgetCommand(process.argv.slice(2)),null,2));}catch(e){console.error(e.message);process.exitCode=1;}}
