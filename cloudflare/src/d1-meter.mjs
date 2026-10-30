// Request-local accounting from D1's own metadata. No telemetry table, no
// extra queries, and no estimate of the account's remaining daily allowance.
export function meterD1(database) {
  const stats={calls:0,rowsRead:0,rowsWritten:0,complete:true};
  const native=new WeakMap();
  function consume(result) {
    const meta=result?.meta;
    if(result?.success===false||!Number.isSafeInteger(meta?.rows_read)||meta.rows_read<0||!Number.isSafeInteger(meta?.rows_written)||meta.rows_written<0) {stats.complete=false;return;}
    stats.rowsRead+=meta.rows_read;stats.rowsWritten+=meta.rows_written;
    if(!Number.isSafeInteger(stats.rowsRead)||!Number.isSafeInteger(stats.rowsWritten))stats.complete=false;
  }
  async function execute(action,batch=null) {
    stats.calls++;
    try {
      const result=await action();
      if(batch!==null){if(!Array.isArray(result)||result.length!==batch)throw new Error('Invalid D1 batch result');for(const r of result)consume(r);}
      else consume(result);
      return result;
    } catch(error){stats.complete=false;throw error;}
  }
  function wrap(statement) {
    const prepared={
      bind(...values){return wrap(statement.bind(...values));},
      async first(){
        // first() omits meta; all() supplies the same row query plus metadata.
        // Every first() query in ConfigStore is bounded to a singleton/ID.
        const result=await execute(()=>statement.all());
        if(!Array.isArray(result.results)){stats.complete=false;throw new Error('Invalid D1 row result');}
        return result.results[0]??null;
      },
      all:()=>execute(()=>statement.all()),
      run:()=>execute(()=>statement.run()),
    };
    native.set(prepared,statement);return prepared;
  }
  return {stats,db:{
    prepare(query){return wrap(database.prepare(query));},
    batch(statements){
      const unwrapped=statements.map(s=>{const v=native.get(s);if(!v)throw new Error('Foreign D1 statement');return v;});
      return execute(()=>database.batch(unwrapped),unwrapped.length);
    },
  },headers(){
    return {'X-Unified-D1-Calls':String(stats.calls),'X-Unified-D1-Meta-Complete':String(stats.complete),
      ...(stats.complete?{'X-Unified-D1-Rows-Read':String(stats.rowsRead),'X-Unified-D1-Rows-Written':String(stats.rowsWritten)}:{})};
  }};
}
