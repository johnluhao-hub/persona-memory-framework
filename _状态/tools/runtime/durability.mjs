// Use only the SDK durability barrier. A missing listener is never success;
// interrupted hot-unload work must not become a new persistence failure.
export async function flushSources(owners,{flush,signal}){
  const results=[];
  for(const owner of owners){
    signal.throwIfAborted();
    try{
      const participated=await flush(owner.session);signal.throwIfAborted();
      if(participated!==true)throw Object.assign(Error('DSH persistence durability listener missing'),{code:'FLUSH_LISTENER_MISSING'});
      results.push({sessionId:owner.id,ok:true});
    }catch(error){
      signal.throwIfAborted();
      results.push({sessionId:owner.id,ok:false,code:String(error.code??error.name??'Error'),error:String(error.message??error).slice(0,600)});
    }
  }
  return results;
}
