// Smart HTTP v0, one branch, self-contained SHA-1 pack (no thin-pack).
const text = new TextDecoder()
const packet = s => (s.length+4).toString(16).padStart(4,'0')+s
const limit = 48*1024*1024

export async function download(url,branch,depth) {
  const remote='https://cors.isomorphic-git.org/'+url.slice(8)
  const get=await fetch(remote+'/info/refs?service=git-upload-pack',{credentials:'omit'})
  if(!get.ok)throw Error('Could not discover remote refs: '+get.status)
  const refs=await get.text()
  const head=refs.match(/([0-9a-f]{40}) HEAD\0/)
  if(!head)throw Error('Expected a public SHA-1 repository with a default branch.')
  branch ||= refs.match(/symref=HEAD:refs\/heads\/([^\s\0]+)/)?.[1]
  const ref=refs.split('\n').find(line=>line.slice(44).trim()==='refs/heads/'+branch)
  if(branch&&!ref)throw Error("Remote branch is unavailable.")
  const tip=ref?.slice(4,44) ?? head[1]
  const body=packet('want '+tip+' ofs-delta\n')+packet('deepen '+depth+'\n')+'0000'+packet('done\n')
  const res=await fetch(remote+'/git-upload-pack',{method:'POST',credentials:'omit',headers:{'Content-Type':'application/x-git-upload-pack-request',Accept:'application/x-git-upload-pack-result'},body})
  if(!res.ok)throw Error('Fetch failed: '+res.status)
  const reader=res.body.getReader()
  const chunks=[]
  let size=0
  for(;;){
    const {value,done}=await reader.read()
    if(done)break
    size+=value.length
    if(size>limit){await reader.cancel();throw Error('Pack exceeds the 48 MiB preview limit')}
    chunks.push(value)
  }
  const bytes=new Uint8Array(size)
  let at=0
  for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length}
  at=0
  while(at+4<=size){
    const header=text.decode(bytes.subarray(at,at+4))
    if(header==='PACK')return {pack:bytes.subarray(at),tip,branch}
    if(!/^[0-9a-f]{4}$/i.test(header))break
    const n=parseInt(header,16)
    if(n && n<4 || at+n>size)break
    at+=n||4
  }
  throw Error('Remote did not return a Git pack')
}
