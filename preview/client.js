const encoder=new TextEncoder(),decoder=new TextDecoder()
const textLimit=2*1024*1024,imageLimit=16*1024*1024
const imageTypes={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',jpe:'image/jpeg',jfif:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif',bmp:'image/bmp',ico:'image/x-icon',svg:'image/svg+xml'}
export function imageType(path){
  const name=path.slice(path.lastIndexOf('/')+1),dot=name.lastIndexOf('.')
  return dot>0?imageTypes[name.slice(dot+1).toLowerCase()]??null:null
}
export async function execute(api,invoke,action,arg,pack=new Uint8Array()){
  const key=encoder.encode(action+' '+arg)
  const image=action==='read'?imageType(arg):null
  const allocate=n=>{
    const p=api.blood_alloc(n||1,16)
    if(!p)throw Error('Insufficient WASM memory')
    return p
  }
  const cap=action==='read'?image?imageLimit:textLimit:8*1024*1024
  const p=allocate(key.length), q=allocate(pack.length), b=allocate(cap)
  new Uint8Array(api.memory.buffer,p,key.length).set(key)
  new Uint8Array(api.memory.buffer,q,pack.length).set(pack)
  const n=await invoke(api.view_read,p,key.length,q,pack.length,b,cap)
  if(n>cap && action==='read')return {message:`Preview limited to ${cap/(1024*1024)} MiB.`,size:n}
  if(n<0)throw Error(({[-3]:'No unique local commit matches this hash. Fetch more history or use a longer hash.'})[n]??'Blood Git '+action+' failed ('+n+')')
  const data=new Uint8Array(api.memory.buffer,b,n)
  if(action==='read'){
    if(image)return {size:n,image,bytes:data.slice()}
    return {size:n,...(data.includes(0)?{message:'Binary file'}:{text:decoder.decode(data)})}
  }
  return JSON.parse(decoder.decode(data))
}
