import {download} from './transport.js'
import {execute} from './client.js'

const root=async()=> (await navigator.storage.getDirectory()).getDirectoryHandle('repo-view',{create:true})
const encoder=new TextEncoder()
const modulePromise=WebAssembly.compileStreaming(fetch('read.wasm'))
const runtimePromise=modulePromise.then(async module=>{
  const {exports}=new WebAssembly.Instance(module,{env:{opfs_request:()=>0n,opfs_take(){},opfs_meta:()=>0n}})
  const ptr=exports.opfs_js_ptr(),len=exports.opfs_js_len()
  const source=new TextDecoder().decode(new Uint8Array(exports.memory.buffer,ptr,len))
  return import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})))
})
const progress=message=>postMessage({progress:message})
const sessions=new Map()
function closeSession(id){
  const session=sessions.get(id)
  if(session){try{session.close()}finally{sessions.delete(id)}}
}
async function load(dir,path) {
  const handle=await dir.getFileHandle(path)
  return JSON.parse(await (await handle.getFile()).text())
}
async function save(dir,path,data) {
  const {replaceFile}=await runtimePromise
  const handle=await dir.getFileHandle(path,{create:true})
  await replaceFile(handle,encoder.encode(JSON.stringify(data)))
}
async function git(id,dir,action,arg='',pack){
  const {mount,openSession}=await runtimePromise
  let session=sessions.get(id)
  if(!session){
    const volume=await dir.getDirectoryHandle('git',{create:true})
    session=openSession(volume)
    sessions.set(id,session)
  }
  return mount(await modulePromise,session,(api,invoke)=>execute(api,invoke,action,arg,pack))
}

async function importBranch(dir,repo,depth) {
  progress('Fetching objects…')
  const {pack,tip,branch}=await download(repo.url,repo.branch,depth)
  progress('Indexing objects…')
  const {commits,...state}=await git(repo.id,dir,'import',tip,pack)
  Object.assign(repo,state,{branch,depth})
  await save(dir,'manifest.json',repo)
  return {repo,commits}
}
async function clone(input) {
  const url=new URL(input.trim())
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname==='/')
    throw Error('Enter a public HTTPS Git URL without credentials or query parameters.')
  url.pathname=url.pathname.replace(/\/+$/,'')
  if(url.hostname==='github.com'&&!url.pathname.endsWith('.git'))url.pathname+='.git'
  const name=url.host+url.pathname.replace(/\.git$/,'')
  const id=crypto.randomUUID(),base=await root()
  const dir=await base.getDirectoryHandle(id,{create:true})
  try {return (await importBranch(dir,{name,id,url:url.href},10)).repo}
  catch(e){closeSession(id);await base.removeEntry(id,{recursive:true});throw e}
}

// Old previews stored their original .git pack/index pairs as loose OPFS
// files. Import them locally on first use. Keep the originals intact.
async function migrate(dir,repo){
  let gitdir=await (await dir.getDirectoryHandle('repo')).getDirectoryHandle('.git')
  let packs=await (await gitdir.getDirectoryHandle('objects')).getDirectoryHandle('pack')
  for await (const [name,file] of packs.entries()){
    if(!/^pack-[0-9a-f]{40}\.(idx|pack)$/.test(name))continue
    const data=await (await file.getFile()).arrayBuffer()
    await git(repo.id,dir,'legacy',name,new Uint8Array(data))
  }
  const {commits,...state}=await git(repo.id,dir,'attach',repo.sha+' '+(repo.tip||repo.sha))
  const url=(repo.name.includes('.git/')||repo.name.split('/')[0].includes('.')&&repo.name.split('/').length>2?'https://':'https://github.com/')+repo.name+'.git'
  Object.assign(repo,state,{url})
  await save(dir,'manifest.json',repo)
}

async function request({action,id,path,url,selection,hash}){
  const base=await root()
  if(action==='save')return save(base,'selection.json',selection)
  if(action==='load'){
    try{return await load(base,'selection.json')}
    catch(e){if(e.name!=='NotFoundError')throw e;return {paths:{}}}
  }
  if(action==='clone')return clone(url)
  if(action==='remove'){closeSession(id);return base.removeEntry(id,{recursive:true})}
  if(action==='list'){
    const repos=[]
    for await(const dir of base.values()){
      if(dir.kind!=='directory')continue
      try{repos.push(await load(dir,'manifest.json'))}
      catch(e){if(e.name!=='NotFoundError')throw e}
    }
    return repos
  }
  const dir=await base.getDirectoryHandle(id)
  const repo=await load(dir,'manifest.json')
  if(!repo.url)await migrate(dir,repo)
  if(action==='read')return git(id,dir,'read',path)
  if(action==='fetch')return importBranch(dir,repo,(repo.depth??1)+50)
  if(action==='checkout'&&!/^[0-9a-f]{4,40}$/i.test(hash.trim()))throw Error('Enter 4–40 hexadecimal characters.')
  const {commits,...state}=await git(id,dir,action,hash?.trim().toLowerCase())
  Object.assign(repo,state)
  if(action==='checkout')await save(dir,'manifest.json',repo)
  return {repo,commits}
}
let pending=Promise.resolve()
onmessage=({data})=>{
  pending=pending.then(async()=>{
    try{
      const value=await request(data)
      postMessage({seq:data.seq,value},value?.bytes?[value.bytes.buffer]:[])
    }
    catch(e){postMessage({seq:data.seq,error:e.message})}
  })
}
