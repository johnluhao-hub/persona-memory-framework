import path from 'node:path';
import {budgetedModelCall} from './runtime/model-spend-gate.mjs';
// Both direct API and native-SDK experiments must use this entry, with the same
// externally selected campaign. Never derive a new budget from an isolated library.
export async function runModelExperiment(request,transport){
 const gateRoot=process.env.DSH_MODEL_BUDGET_ROOT,campaignId=process.env.DSH_MODEL_CAMPAIGN;
 if(!gateRoot||!path.isAbsolute(gateRoot)||!campaignId)throw Object.assign(Error('explicit shared model campaign required'),{code:'MODEL_BUDGET_BLOCKED'});
 return budgetedModelCall({...request,gateRoot,campaignId,transport});
}
