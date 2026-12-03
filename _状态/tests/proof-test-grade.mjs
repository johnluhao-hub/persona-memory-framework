import {decodeEvidence,expandGlobal,GATES} from '../tools/runtime/reconstruction-proof.mjs';
export function gradeGlobal(c,raw){try{const review=decodeEvidence(c,expandGlobal(c,raw));return {actual:review.candidateVerdict,correct:review.candidateVerdict===c.expectedVerdict&&GATES.every(g=>review.gates[g]===c.gateLabels?.[g])};}catch(e){return {actual:'unknown',correct:false,error:e.message};}}
