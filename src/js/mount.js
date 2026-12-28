const encoder = new TextEncoder(), decoder = new TextDecoder()
const errors = {NotFoundError:-1, NotAllowedError:-2, SecurityError:-2,
  InvalidModificationError:-7, NoModificationAllowedError:-8, TypeError:-6}
// WebKit's OPFS file APIs treat views into WASM memory (and some subarray
// views) as their whole backing buffer. Copy views only in WebKit browsers.
const copyViews = typeof navigator !== 'undefined' &&
  /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg\//.test(navigator.userAgent)
const COPY_CHUNK = 1024*1024
function fail(code) { throw Object.assign(new Error('OPFS'), {status:code}) }
function inodeOf(key) {
  let id = 2166136261
  for (const byte of encoder.encode(key)) id = Math.imul(id^byte,16777619)
  return BigInt(id>>>0)
}
function closeEntry(entry) {
  try { entry.io.flush() } finally { entry.io.close() }
}
function readInto(io,dest,at) {
  if (!copyViews) return io.read(dest,{at})
  const buf = new Uint8Array(dest.length)
  const n = io.read(buf,{at})
  dest.set(buf.subarray(0,n))
  return n
}
function writeChunks(io,data,at) {
  const payload = copyViews ? data.slice() : data
  let n = 0
  while (n<payload.length) {
    const chunk = n===0 ? payload : copyViews ? payload.slice(n) : payload.subarray(n)
    const wrote = io.write(chunk,{at:at+n})
    if (!wrote) fail(-9)
    n += wrote
  }
  return n
}

class Session {
  constructor(root, options={}) {
    this.root = root
    this.state = new Directory(root,true,options.maxOpenFiles??64)
    this.closed = false
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.state.closeAll()
  }
}

export function openSession(root, options) {
  return new Session(root,options)
}

// Suspend only the requesting import. Rewinding restores the original WASM
// stack and returns its completed result without repeating the operation.
export async function mount(module, root, run) {
  const session = root instanceof Session ? root : null
  if (session && session.closed) throw Error('Session is closed')
  const state = session ? session.state : new Directory(root,false)
  let api, stack, pending, result
  const view = (p,n) => new Uint8Array(api.memory.buffer,p,n)
  const env = {
    opfs_request(o,on,p,pn,b,bn,fd,at,len) {
      if (api.asyncify_get_state() === 2) {
        api.asyncify_stop_rewind()
        return result
      }
      const op = decoder.decode(view(o,on))
      state.read = state.bytes = null
      if (fd) {
        try {
          const value = state.requestSync(op,view(b,bn),fd,Number(at),Number(len))
          if (value !== null) return BigInt(value)
        } catch (e) {
          return BigInt(e.status ?? errors[e.name] ?? -9)
        }
      }
      pending = state.request(op,decoder.decode(view(p,pn)),view(b,bn),fd,Number(at),Number(len))
        .then(BigInt, e=>BigInt(e.status ?? errors[e.name] ?? -9))
      api.asyncify_start_unwind(stack)
      return 0n
    },
    opfs_take(p,n) {
      const pending = state.read
      state.read = null
      if (pending) {
        try {
          if (n > 0) {
            const got = readInto(pending.io,view(p,n),pending.pos)
            if (pending.d && pending.op==='next') pending.d.pos = pending.pos + got
          }
        } finally {
          if (pending.closeAfter) state.closeTemporary(pending.entry)
        }
        return
      }
      if (n > 0) view(p,n).set(state.bytes)
      state.bytes = null
    },
    opfs_meta(i) { return i===3 ? BigInt(crypto.getRandomValues(new Uint32Array(1))[0]) : state.meta[i] }
  }
  api = new WebAssembly.Instance(module,{env}).exports
  api.__wasm_call_ctors?.()
  const capacity = 1024*1024
  stack = api.blood_alloc(capacity,16)
  if (!stack) throw Error('No WASM stack space')
  new Uint32Array(api.memory.buffer,stack,2).set([stack+8,stack+capacity])
  async function invoke(fn,...args) {
    for (;;) {
      const value = fn(...args)
      if (!api.asyncify_get_state()) return value
      api.asyncify_stop_unwind()
      result = await pending
      api.asyncify_start_rewind(stack)
    }
  }
  try { return await run(api,invoke) }
  finally {
    if (session) state.endRun()
    else state.closeAll()
  }
}

class Directory {
  constructor(root, persist=false, maxCached=64) {
    this.root = root
    this.persist = persist
    this.maxCached = maxCached
    this.files = new Map()
    this.fds = new Map()
    this.next = 10
    this.clock = 0
    this.read = null
    this.bytes = null
  }
  touch(entry) {
    entry.lastUsed = ++this.clock
    return entry
  }
  addEntry(entry) {
    this.files.set(entry.key,entry)
    this.touch(entry)
    this.trimCache(entry)
    return entry
  }
  trimCache(keep) {
    if (!this.persist || this.files.size <= this.maxCached) return
    const idle = [...this.files.values()].filter(e=>e.refs===0 && e!==keep).sort((a,b)=>a.lastUsed-b.lastUsed)
    while (this.files.size > this.maxCached && idle.length) {
      const entry = idle.shift()
      try { closeEntry(entry) } catch {}
      if (this.files.get(entry.key)===entry) this.files.delete(entry.key)
    }
  }
  evict(key) {
    const entry = this.files.get(key)
    if (!entry || entry.refs > 0) return
    try { closeEntry(entry) } finally { if (this.files.get(key)===entry) this.files.delete(key) }
  }
  evictTree(prefix) {
    for (const key of [...this.files.keys()]) {
      if (key===prefix || key.startsWith(prefix+'/')) this.evict(key)
    }
  }
  releaseEntry(entry) {
    entry.refs--
    if (entry.refs > 0) return
    entry.refs = 0
    if (this.persist) {
      entry.io.flush()
      this.touch(entry)
      this.trimCache(entry)
    } else {
      try { closeEntry(entry) } finally { if (this.files.get(entry.key)===entry) this.files.delete(entry.key) }
    }
  }
  closeFd(fd,d) {
    this.fds.delete(fd)
    this.releaseEntry(d.entry)
  }
  closeTemporary(entry) {
    try { closeEntry(entry) } finally { if (this.files.get(entry.key)===entry) this.files.delete(entry.key) }
  }
  endRun() {
    const fds = [...this.fds.values()]
    this.fds.clear()
    for (const d of fds) {
      try { this.releaseEntry(d.entry) } catch {}
    }
    this.next = 10
    this.read = this.bytes = null
  }
  closeAll() {
    this.fds.clear()
    this.read = this.bytes = null
    for (const entry of this.files.values()) {
      try { closeEntry(entry) } catch {}
    }
    this.files.clear()
    this.next = 10
  }
  async locate(path, parents=false) {
    if (!path || path.includes('\0')) fail(-6)
    const parts = []
    for (const part of path.split('/')) {
      if (!part || part==='.') continue
      if (part==='..') { if (!parts.pop()) fail(-2) }
      else parts.push(part)
    }
    const key = parts.join('/'), name = parts.pop()
    let dir = this.root
    for (const part of parts) dir = await directory(dir,part,parents)
    return {dir,name,key}
  }
  async resolve(path) {
    if (!path || path.includes('\0')) fail(-1)
    const parts = [], dirs = [this.root]
    let exists = true, isDir = true
    for (const part of path.split('/')) {
      if (!part || part==='.') continue
      if (part==='..') {
        if (!exists) fail(-1)
        if (!isDir) fail(-4)
        if (parts.length) { parts.pop(); dirs.pop() }
        continue
      }
      if (exists && isDir) {
        let handle = null
        try { handle = await lookup(dirs[dirs.length-1],part) }
        catch (e) { if (e.name!=='NotFoundError') throw e }
        parts.push(part)
        if (!handle) { exists = false; isDir = false; continue }
        if (handle.kind==='directory') { dirs.push(handle); exists = true; isDir = true }
        else { exists = true; isDir = false }
      } else {
        if (exists) fail(-4)
        parts.push(part)
      }
    }
    const leaf = path.split('/').filter(s=>s.length>0).pop()
    if (exists && !isDir && (leaf==='.' || path.endsWith('/'))) fail(-4)
    return '/'+parts.join('/')
  }
  writeFd(d,data,op,at) {
    const {entry,flags} = d, {io} = entry
    if (!(flags&2)) fail(-2)
    if (op==='patch' && (flags&32)) fail(-6)
    if (op==='patch' && !Number.isSafeInteger(at+data.length)) fail(-6)
    const pos = op==='patch' ? at : flags&32 ? io.getSize() : d.pos
    const n = writeChunks(io,data,pos)
    if (op==='put') d.pos = pos+n
    entry.modified = undefined
    this.touch(entry)
    return n
  }
  readPlan(d,op,at,len) {
    if (!(d.flags&1)) fail(-2)
    const {entry} = d
    const size = entry.io.getSize()
    const pos = op==='next' ? d.pos : op==='read' ? 0 : at
    const n = op==='read' ? size : Math.min(len,Math.max(0,size-pos))
    return {d,entry,io:entry.io,op,pos,n}
  }
  requestSync(op,data,fd,at,len) {
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(len)) fail(-6)
    if (!fd) return null
    const d = this.fds.get(fd)
    if (!d) return null
    const {entry,flags} = d, {io} = entry
    switch (op) {
      case 'close': this.closeFd(fd,d); return 0
      case 'stat':
        if (entry.modified === undefined) return null
        this.meta = [0n,entry.modified,entry.id]
        return io.getSize()
      case 'sync': io.flush(); return 0
      case 'truncate':
        if (!(flags&2)) fail(-2)
        io.truncate(at)
        entry.modified = undefined
        return 0
      case 'patch': case 'put': return this.writeFd(d,data,op,at)
      case 'read': case 'next': case 'at': {
        const pending = this.readPlan(d,op,at,len)
        this.read = pending
        return pending.n
      }
      default: return null
    }
  }
  async request(op,path,data,fd,at,len) {
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(len)) fail(-6)
    if (fd) {
      const d = this.fds.get(fd)
      if (!d) fail(-6)
      const {entry,flags} = d, {io,key} = entry
      switch (op) {
        case 'close': this.closeFd(fd,d); return 0
        case 'stat': return this.stat(key,entry.file,io,entry)
        case 'sync': io.flush(); return 0
        case 'truncate':
          if (!(flags&2)) fail(-2)
          io.truncate(at)
          entry.modified = undefined
          return 0
        case 'patch': case 'put': return this.writeFd(d,data,op,at)
        case 'read': case 'next': case 'at': {
          if (!(flags&1)) fail(-2)
          const pos = op==='next' ? d.pos : at
          const n = this.readIntoBuffer(io,pos,op==='read' ? io.getSize() : len)
          if (op==='next') d.pos += n
          return n
        }
        default: fail(-6)
      }
    }
    if (op==='resolve') {
      this.bytes = encoder.encode(await this.resolve(path))
      return this.bytes.length
    }
    let target
    try { target = await this.locate(path,op==='mkdirs') }
    catch (e) {
      if (op==='tree' && (e.status===-1 || e.name==='NotFoundError')) return 0
      if (op==='mkdirs' && e.status===-4) fail(-3)
      throw e
    }
    const {dir,name,key} = target
    const open = this.files.get(key)
    if (op==='list' || op==='syncdir' || op==='mkdirs') {
      let sub
      try { sub = name ? await directory(dir,name,op==='mkdirs') : dir }
      catch (e) { if (op==='mkdirs' && e.status===-4) fail(-3); throw e }
      if (op!=='list') return 0
      const rows = []
      for await (const [leaf,h] of sub.entries()) rows.push((h.kind==='file'?'f':'d')+leaf)
      rows.sort((a,b)=>a===b?0:a.slice(1)<b.slice(1)?-1:1)
      this.bytes = encoder.encode(rows.join('\0'))
      return this.bytes.length
    }
    if (op==='stat') {
      const h = name ? await lookup(dir,name) : dir
      return this.stat(key,h,open?.io,open)
    }
    if (!name) fail(-5)
    if (op==='mkdir') {
      if (await exists(dir,name)) fail(-3)
      await directory(dir,name,true)
      return 0
    }
    if (op==='remove' || op==='tree') {
      this.evictTree(key)
      try { await dir.removeEntry(name,{recursive:op==='tree'}) }
      catch (e) { if (op==='tree' && e.name==='NotFoundError') return 0; throw e }
      this.evictTree(key)
      return 0
    }
    if (op==='rename' || op==='copy') {
      const source = await lookup(dir,name)
      const target = await this.locate(decoder.decode(data))
      if (!target.name) fail(-5)
      if (op==='copy' && key===target.key) fail(-6)
      if (op==='rename' && key===target.key) return 0
      if (op==='copy' && source.kind!=='file') fail(-5)
      if (op==='copy' && at && await exists(target.dir,target.name)) fail(-3)
      if (op==='rename' && target.key.startsWith(key+'/')) fail(-6)
      if (op==='rename') this.evictTree(key)
      if (op==='rename') {
        if (await exists(target.dir,target.name)) {
          if (source.kind!=='file') fail(-3)
          const file = await regular(target.dir,target.name,true)
          await this.copyFileTo(source,key,file,target.key)
          await dir.removeEntry(name)
          return 0
        }
        if (source.move) { await source.move(target.dir,target.name); return 0 }
        if (source.kind==='file') {
          const file = await regular(target.dir,target.name,true)
          await this.copyFileTo(source,key,file,target.key)
          await dir.removeEntry(name)
          return 0
        }
        await this.copyDir(source,target.dir,target.name,key,target.key)
        await dir.removeEntry(name,{recursive:true})
        return 0
      }
      const file = await regular(target.dir,target.name,true)
      return await this.copyFileTo(source,key,file,target.key)
    }
    if (op==='open') {
      if ((at&8) && await exists(dir,name)) fail(-3)
      let entry = open
      if (!entry) {
        const file = await regular(dir,name,!!(at&4))
        entry = this.addEntry({file,key,io:await file.createSyncAccessHandle(),refs:0,id:inodeOf(key),modified:undefined,lastUsed:0})
      }
      this.touch(entry)
      if (at&16) {
        entry.io.truncate(0)
        entry.modified = undefined
      }
      entry.refs++
      this.fds.set(++this.next,{entry,flags:at,pos:0})
      return this.next
    }
    if (op==='write') {
      const cached = this.files.get(key)
      if (cached) {
        if (cached.refs > 0) fail(-8)
        cached.io.truncate(0)
        writeChunks(cached.io,data,0)
        cached.io.flush()
        cached.modified = undefined
        this.touch(cached)
        return 0
      }
      await replaceFile(await regular(dir,name,true),data)
      return 0
    }
    if (op!=='read') fail(-6)
    let entry = open, closeAfter = false
    if (!entry) {
      const file = await regular(dir,name,false)
      entry = this.addEntry({file,key,io:await file.createSyncAccessHandle(),refs:0,id:inodeOf(key),modified:undefined,lastUsed:0})
      closeAfter = !this.persist
    } else this.touch(entry)
    const n = entry.io.getSize()
    this.read = {entry,io:entry.io,op:'read',pos:0,n,closeAfter}
    return n
  }
  readIntoBuffer(io,at,len) {
    const buf = new Uint8Array(Math.min(len,Math.max(0,io.getSize()-at)))
    const n = buf.length ? io.read(buf,{at}) : 0
    this.bytes = buf.subarray(0,n)
    return n
  }
  async stat(key,h,io,entry) {
    const isDir = h.kind==='directory'
    const file = isDir ? null : await h.getFile()
    const modified = BigInt(file?.lastModified??0)*1000000n
    if (entry) {
      entry.modified = modified
      this.touch(entry)
    }
    this.meta = [isDir?1n:0n,modified,entry?.id??inodeOf(key)]
    return io ? io.getSize() : file?.size??0
  }
  async copyFileTo(source,sourceKey,targetFile,targetKey) {
    const sourceOpen = this.files.get(sourceKey)
    if (sourceOpen) this.touch(sourceOpen)
    const sourceHandle = sourceOpen ? null : await source.createSyncAccessHandle()
    const sourceIo = sourceOpen ? sourceOpen.io : sourceHandle
    const targetOpen = this.files.get(targetKey)
    if (targetOpen) this.touch(targetOpen)
    let targetHandle = null
    try {
      if (!targetOpen) targetHandle = await targetFile.createSyncAccessHandle()
      const targetIo = targetOpen ? targetOpen.io : targetHandle
      const size = sourceIo.getSize()
      let at = 0
      while (at<size) {
        const buf = new Uint8Array(Math.min(COPY_CHUNK,size-at))
        const got = sourceIo.read(buf,{at})
        if (!got) break
        let off = 0
        while (off<got) {
          const chunk = off===0 && got===buf.length ? buf : copyViews ? buf.slice(off,got) : buf.subarray(off,got)
          const wrote = targetIo.write(chunk,{at:at+off})
          if (!wrote) fail(-9)
          off += wrote
        }
        at += got
      }
      targetIo.truncate(at)
      targetIo.flush()
      if (targetOpen) {
        targetOpen.modified = undefined
        this.touch(targetOpen)
      }
      return at
    } finally {
      try { if (targetHandle) targetHandle.close() } finally { if (sourceHandle) sourceHandle.close() }
    }
  }
  async copyDir(source,parent,name,sourcePrefix,targetPrefix) {
    const dest = await directory(parent,name,true)
    for await (const [leaf,h] of source.entries()) {
      const srcKey = sourcePrefix ? sourcePrefix+'/'+leaf : leaf
      const dstKey = targetPrefix ? targetPrefix+'/'+leaf : leaf
      if (h.kind==='file') {
        const file = await regular(dest,leaf,true)
        await this.copyFileTo(h,srcKey,file,dstKey)
      } else await this.copyDir(h,dest,leaf,srcKey,dstKey)
    }
  }
}

async function directory(dir,name,create) {
  try { return await dir.getDirectoryHandle(name,{create}) }
  catch(e) { if (e.name==='TypeMismatchError') fail(-4); throw e }
}
async function regular(dir,name,create) {
  try { return await dir.getFileHandle(name,{create}) }
  catch(e) { if (e.name==='TypeMismatchError') fail(-5); throw e }
}
async function lookup(dir,name) {
  try { return await dir.getFileHandle(name) }
  catch(e) { if (e.name==='TypeMismatchError') return dir.getDirectoryHandle(name); throw e }
}
async function exists(dir,name) {
  try { await lookup(dir,name); return true }
  catch(e) { if (e.name==='NotFoundError') return false; throw e }
}
// OPFS writable streams are unavailable in earlier WebKit workers.
export async function replaceFile(file, bytes, copy=copyViews) {
  const data = copy ? bytes.slice() : bytes
  if (file.createWritable) {
    const out = await file.createWritable()
    try { await out.write(data); await out.close() }
    catch (error) { await out.abort().catch(()=>{}); throw error }
    return
  }
  const handle = await file.createSyncAccessHandle()
  try {
    let at = 0
    while (at < data.length) {
      const chunk = at===0 ? data : copyViews ? data.slice(at) : data.subarray(at)
      const n = handle.write(chunk,{at})
      if (!n) throw Error('Incomplete OPFS write')
      at += n
    }
    handle.truncate(at)
    handle.flush()
  } finally { handle.close() }
}
