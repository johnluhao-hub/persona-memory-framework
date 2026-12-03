// Structured background work only. Main chat configuration never enters this policy.
export const STRICT_MAINTENANCE_JSON='只输出一个完整的严格JSON对象，正确转义字符串。补查只交historyRequest，证据仍缺只交defer。最终草稿包含schema、review、events、patterns、observations、relation。最终独审通过只交accept:true与reason；拒绝交accept:false、reason与findings，每项只含path、reason。不得因证据不足编造事实或默许空稿。';
// Only this installed, inspected route is opted in. Similar-looking aliases stay unchanged.
export const NON_THINKING_PROVIDERS=Object.freeze(['deepseek-official']);
const deepseek=c=>NON_THINKING_PROVIDERS.includes(c?.provider);
export const PROOF_THINKING_KINDS=Object.freeze(['reconstruction-generation','reconstruction-essential-left','reconstruction-essential-right','reconstruction-evidence-review','reconstruction-evidence-review-repair-low']);
export const maintenanceTokenLimit=kind=>kind==='reconstruction-evidence-review-repair-low'?9000:6000;
export function maintenanceRoute(config,{kind=null}={}){
  if(PROOF_THINKING_KINDS.includes(kind)){
    if(!deepseek(config)||config.model!=='deepseek-flash')throw Object.assign(Error('automatic essential/evidence route requires the inspected DeepSeek Flash provider'),{code:'BUDGET_POLICY'});
    const {temperature,...base}=config;return {...base,maxTokens:maintenanceTokenLimit(kind),reasoningEffort:'low'};
  }
  return {...config,maxTokens:6000,...deepseek(config)?{reasoningEffort:'off'}:{},
    ...deepseek(config)&&['reconstruction-generation','reconstruction-review','reconstruction-evidence-review-repair-disabled'].includes(kind)?{temperature:0}:{}};
}
export function verifyMaintenanceRoute(requested,effective,{kind=null}={}){
  if(effective?.provider!==requested.provider||effective?.model!==requested.model||requested?.maxTokens!==maintenanceTokenLimit(kind)||effective?.maxTokens!==maintenanceTokenLimit(kind)||deepseek(requested)&&(!['off','low'].includes(requested.reasoningEffort)||effective.reasoningEffort!==requested.reasoningEffort))throw Object.assign(Error('prepared maintenance route changed model/budget or the requested bounded reasoning mode'),{code:'BUDGET_POLICY'});
  if(requested.temperature!==undefined&&effective.temperature!==requested.temperature)throw Object.assign(Error('prepared maintenance route changed requested temperature'),{code:'BUDGET_POLICY'});
  return effective;
}
