const decoder = new TextDecoder()
async function loadRuntime(module) {
  const {exports} = new WebAssembly.Instance(module,{env:{opfs_request:()=>0n,opfs_take(){},opfs_meta:()=>0n}})
  const ptr = exports.opfs_js_ptr(), len = exports.opfs_js_len()
  const source = decoder.decode(new Uint8Array(exports.memory.buffer,ptr,len))
  return import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})))
}
async function runActions(runtime,module,root,session,actions) {
  const results = []
  const target = session ?? root
  for (const action of actions) {
    try {
      const code = await runtime.mount(module,target,async (api,invoke) => {
        const p = api.blood_alloc(2048,16)
        if (!p) throw Error('alloc failed')
        new Uint8Array(api.memory.buffer,p,2048).fill(0)
        const n = await invoke(api[action],p,2048)
        if (n === 0) return {ok:true,code:0}
        let msg = ''
        if (n < 0) {
          const bytes = new Uint8Array(api.memory.buffer,p,2048)
          let len = 0
          while (len < bytes.length && bytes[len] !== 0) len++
          msg = decoder.decode(bytes.subarray(0,len))
        }
        return {ok:false,code:n,msg}
      })
      results.push({action,...code})
      if (!code.ok) break
    } catch (e) {
      results.push({action,ok:false,error:String(e)+' '+(e.stack||'')})
      break
    }
  }
  return results
}

onmessage = async ({data}) => {
  try {
    const module = await WebAssembly.compile(data.wasm)
    const runtime = await loadRuntime(module)
    const base = await navigator.storage.getDirectory()
    const results = []
    const runs = [
      {session:true,actions:['view_fs_basic','view_fs_fds','view_fs_modes','view_fs_mutations','view_fs_cache','view_fs_cache']},
      {session:false,actions:['view_fs_basic','view_fs_fds','view_fs_modes','view_fs_mutations','view_fs_cache']}
    ]
    for (const [i,spec] of runs.entries()) {
      const name = 'fstest-'+data.id+'-'+i
      const root = await base.getDirectoryHandle(name,{create:true})
      const session = spec.session ? runtime.openSession(root) : null
      try {
        const part = await runActions(runtime,module,root,session,spec.actions)
        for (const result of part) results.push({session:spec.session,...result})
      } finally {
        if (session) session.close()
        await base.removeEntry(name,{recursive:true}).catch(()=>{})
      }
      if (!results.every(r=>r.ok)) break
    }
    postMessage({results})
  } catch (e) {
    postMessage({error:String(e)+' '+(e.stack||'')})
  }
}
