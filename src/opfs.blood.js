// Connects Blood's std.sys.Fs to the browser's Origin Private File System.
// A worker does the file work, because only workers can write files in place.
// JSPI pauses Blood until each request finishes.
const encoder = new TextEncoder(), decoder = new TextDecoder()

// Negative results that opfs.blood turns into std.sys.IoKind.
const NOT_FOUND = -1, DENIED = -2, EXISTS = -3, NOT_DIR = -4, IS_DIR = -5,
  INVALID = -6, NOT_EMPTY = -7, WOULD_BLOCK = -8, OTHER = -9
const DOM_ERRORS = {
  NotFoundError: NOT_FOUND,
  NotAllowedError: DENIED,
  SecurityError: DENIED,
  InvalidModificationError: NOT_EMPTY,
  NoModificationAllowedError: WOULD_BLOCK,
  TypeError: INVALID,
}
const statusOf = error => error.status ?? DOM_ERRORS[error.name] ?? OTHER
function fail(status) { throw Object.assign(new Error('OPFS'), {status}) }

// Flags sent by `handle` in opfs.blood.
const READ = 1, WRITE = 2, CREATE = 4, EXCLUSIVE = 8, TRUNCATE = 16, APPEND = 32
// Flags sent by `lock`.
const LOCK_SHARED = 1, LOCK_EXCLUSIVE = 2, LOCK_NO_WAIT = 4

// Keep only the worker alive until its Wasm instance is collected.
const workers = new FinalizationRegistry(worker => worker.terminate())

export class BloodOpfs {
  #instance

  attach(instance) {
    if (this.#instance && this.#instance !== instance) {
      throw new Error('BloodOpfs is already attached to another instance.')
    }
    if (!(instance?.exports?.memory instanceof WebAssembly.Memory)) {
      throw new TypeError('BloodOpfs requires an exported Wasm memory.')
    }
    this.#instance = instance
  }

  constructor(directory) {
    if (!WebAssembly.Suspending) throw new Error('This browser does not support WebAssembly JSPI.')
    let connection, output, meta
    const bytes = (ptr, len) => new Uint8Array(this.#instance.exports.memory.buffer, ptr, len)
    const start = async () => {
      const root = directory === undefined ? await navigator.storage.getDirectory() : directory
      const files = await connect(root)
      if (files.worker) workers.register(this.#instance, files.worker)
      return files
    }
    this.env = {
      opfs_request: new WebAssembly.Suspending(async (op, opLen, path, pathLen, data, dataLen, fd, at, len) => {
        if (!this.#instance) throw new Error('Call opfs.attach(instance) before accessing OPFS.')
        const files = await (connection ??= start())
        try {
          const reply = await files.request([
            decoder.decode(bytes(op, opLen)),
            decoder.decode(bytes(path, pathLen)),
            bytes(data, dataLen).slice(), fd, BigInt.asUintN(64, at), BigInt.asUintN(64, len),
          ])
          output = reply.output
          meta = reply.meta
          return BigInt(reply.result)
        } catch (error) { return BigInt(statusOf(error)) }
      }),
      opfs_take(ptr, len) {
        bytes(ptr, len).set(output)
        output = null
      },
      opfs_meta(field) {
        return field === 3 ? BigInt(crypto.getRandomValues(new Uint32Array(1))[0]) : meta[field]
      },
    }
  }
}

// Starts this file again as a worker, which runs the FileSystem below.
const WORKER = 'opfs.blood'

async function connect(directory) {
  // A dedicated worker already has direct access to synchronous OPFS handles.
  if (typeof DedicatedWorkerGlobalScope !== 'undefined' && self instanceof DedicatedWorkerGlobalScope) {
    return localFiles(directory)
  }
  const worker = new Worker(import.meta.url, {type: 'module', name: WORKER})
  let failure
  const waiting = []
  worker.onmessage = ({data}) => waiting.shift().resolve(data)
  worker.onerror = event => {
    event.preventDefault()
    failure = new Error('The OPFS worker failed: ' + event.message)
    for (const {reject} of waiting.splice(0)) reject(failure)
  }
  const send = (message, transfer = []) => new Promise((resolve, reject) => {
    if (failure) return reject(failure)
    worker.postMessage(message, transfer)
    waiting.push({resolve, reject})
  })
  try {
    await send(directory)
  } catch (error) {
    worker.terminate()
    throw error
  }
  return {
    worker,
    request: args => send(args, [args[2].buffer]),
  }
}

function localFiles(directory) {
  const files = new FileSystem(directory)
  return {
    async request(args) {
      let result
      try { result = await files.request(...args) } catch (error) { result = statusOf(error) }
      const {output, meta} = files
      files.output = null
      return {result, output, meta}
    },
  }
}

function serve() {
  let files, last
  const answer = async data => {
    if (!files) {
      files = localFiles(data)
      return postMessage(null)
    }
    const reply = await files.request(data)
    postMessage(reply, reply.output ? [reply.output.buffer] : [])
  }
  // Answer in order, one at a time.
  self.onmessage = ({data}) => { last = Promise.resolve(last).then(() => answer(data)) }
}

// ---------------------------------------------------------------------------
// Open files. Every descriptor for a path in this tab shares one of these.
// ---------------------------------------------------------------------------

const IN_PLACE = 'readwrite-unsafe'
const canShareInPlace = 'mode' in (globalThis.FileSystemSyncAccessHandle?.prototype ?? {})

async function openContents(handle) {
  if (!canShareInPlace) return new StreamFile(handle, (await handle.getFile()).size)
  return new InPlaceFile(await handle.createSyncAccessHandle({mode: IN_PLACE}))
}

/**
 * Reads and writes the file itself, like a native descriptor. Other tabs can
 * have it open too, and see each write as soon as it happens.
 */
class InPlaceFile {
  constructor(access) { this.access = access }
  get size() { return this.access.getSize() }
  read(start, end) {
    const bytes = new Uint8Array(Math.max(0, Math.min(end, this.size) - start))
    const n = this.access.read(bytes, {at: start})
    return n === bytes.length ? bytes : bytes.slice(0, n)
  }
  write(data, position) {
    if (this.access.write(data, {at: position}) !== data.length) fail(OTHER)
  }
  truncate(size) { this.access.truncate(size) }
  sync() { this.access.flush() }
  publish() {}
  refresh() {}
  close() { this.access.close() }
}

/**
 * For browsers without shared in-place access. A stream edits a copy and
 * replaces the file when it closes, so `publish` closes it before anything
 * else reads the file.
 */
class StreamFile {
  constructor(handle, size) {
    this.handle = handle
    this.size = size
  }
  async change(command, size) {
    this.snapshot = null
    this.writer ??= await this.handle.createWritable({keepExistingData: true})
    await this.writer.write(command)
    this.size = size
  }
  async read(start, end) {
    await this.publish()
    this.snapshot ??= await this.handle.getFile()
    return contents(this.snapshot.slice(start, end))
  }
  write(data, position) {
    return this.change({type: 'write', position, data}, Math.max(this.size, position + data.length))
  }
  truncate(size) { return this.change({type: 'truncate', size}, size) }
  sync() { return this.publish() }
  async publish() {
    const writer = this.writer
    this.writer = null
    await writer?.close()
  }
  // Another tab may have changed the file.
  async refresh() {
    await this.publish()
    this.snapshot = await this.handle.getFile()
    this.size = this.snapshot.size
  }
  close() { return this.publish() }
}

/** A deleted file. Its open descriptors keep working until the last one closes. */
class DeletedFile {
  constructor(bytes) {
    this.buffer = bytes
    this.size = bytes.length
  }
  read(start, end) { return this.buffer.slice(start, Math.min(end, this.size)) }
  write(data, position) {
    const end = position + data.length
    if (end > this.buffer.length) {
      const larger = new Uint8Array(Math.max(end, this.buffer.length * 2))
      larger.set(this.buffer.subarray(0, this.size))
      this.buffer = larger
    }
    this.buffer.set(data, position)
    this.size = Math.max(this.size, end)
  }
  truncate(size) {
    if (size > this.size) this.write(new Uint8Array(size - this.size), this.size)
    else this.buffer.fill(0, size, this.size)
    this.size = size
  }
  sync() {}
  publish() {}
  refresh() {}
  close() {}
}

// Wait for a lock from the Web Locks API, which every tab of the site shares.
// Returns a function that releases it, or null if `ifAvailable` found it taken.
function acquireLock(name, options) {
  return new Promise((resolve, reject) => {
    const held = navigator.locks.request(name, options, lock => {
      if (!lock) return resolve(null)
      return new Promise(release => resolve(async () => { release(); await held }))
    })
    held.catch(reject)
  })
}

class FileSystem {
  open = new Map() // normalized path -> {handle, contents, descriptors}
  descriptors = new Map() // number -> {key, file, flags, position, lock}
  nextDescriptor = 10
  id = crypto.randomUUID() // tells this tab's range locks from other tabs'
  output = null // bytes to return with the result
  meta = [0n, 0n, 0n] // is directory, modified time in ns, inode

  constructor(root) { this.root = root }

  request(op, path, data, fd, at, len) {
    if (op.startsWith('range_')) {
      return this.rangeLock(this.descriptors.get(fd) ?? fail(INVALID), op, at, len)
    }
    at = Number(at)
    len = Number(len)
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(len)) fail(INVALID)
    return fd ? this.descriptorRequest(op, data, fd, at, len) : this.pathRequest(op, path, data, at)
  }

  reply(data) {
    this.output = data
    return data.length
  }

  // Requests on an open file.
  async descriptorRequest(op, data, fd, at, len) {
    const descriptor = this.descriptors.get(fd) ?? fail(INVALID)
    const {key, file, flags} = descriptor
    const slice = async (start, end) => this.reply(await file.contents.read(start, end))
    switch (op) {
      case 'close':
        this.descriptors.delete(fd)
        try {
          if (--file.descriptors) await file.contents.publish()
          else {
            if (this.open.get(key) === file) this.open.delete(key)
            await file.contents.close()
          }
        } finally {
          await descriptor.lock?.release()
          await descriptor.ranges?.release()
        }
        return 0
      case 'lock': return this.lock(descriptor, at)
      case 'stat': {
        await file.contents.publish()
        const modified = file.deleted ? 0 : (await file.handle.getFile()).lastModified
        return this.stat(key, {size: file.contents.size, lastModified: modified})
      }
      case 'sync': await file.contents.sync(); return 0
      case 'read': // the whole file
        if (!(flags & READ)) fail(DENIED)
        return slice(0, Infinity)
      case 'at': // len bytes at an offset
        if (!(flags & READ)) fail(DENIED)
        return slice(at, at + len)
      case 'next': { // len bytes at the descriptor's position
        if (!(flags & READ)) fail(DENIED)
        const n = await slice(descriptor.position, descriptor.position + len)
        descriptor.position += n
        return n
      }
      case 'put': // write at the descriptor's position
        if (!(flags & WRITE)) fail(DENIED)
        if (flags & APPEND) descriptor.position = file.contents.size
        await file.contents.write(data, descriptor.position)
        descriptor.position += data.length
        return data.length
      case 'patch': // write at an offset
        if (!(flags & WRITE)) fail(DENIED)
        if (flags & APPEND) fail(INVALID)
        await file.contents.write(data, at)
        return data.length
      case 'truncate':
        if (!(flags & WRITE)) fail(DENIED)
        await file.contents.truncate(at)
        return 0
      default: fail(INVALID)
    }
  }

  async lockPath(key) {
    // Include the mount point so different mounts of the same file coordinate.
    const root = await navigator.storage.getDirectory()
    const base = await root.resolve(this.root) ?? fail(INVALID)
    return [...base, key].join('/')
  }

  // Web Locks compare names for equality. Serialize the overlap check and
  // publication per file, and publish each descriptor's ranges as one held
  // Web Lock. Closing the tab automatically drops its record.
  async rangeLock(descriptor, op, start, len) {
    const path = await this.lockPath(descriptor.key)
    const prefix = 'opfs-ranges:' + JSON.stringify(path) + ':'
    const end = len === 0n ? 1n << 64n : start + len
    if (end > 1n << 64n) fail(INVALID)
    const exclusive = op === 'range_exclusive' || op === 'range_test'
    const previous = descriptor.ranges

    return navigator.locks.request('opfs-range-guard:' + path, async () => {
      if (op !== 'range_unlock') {
        const {held} = await navigator.locks.query()
        for (const {name} of held) {
          if (!name.startsWith(prefix) || name === previous?.name) continue
          const [, owner, ranges] = JSON.parse(name.slice(prefix.length))
          for (const [lo, hi, writer] of ranges) {
            // Without in-place access a write replaces the whole file, so tabs
            // cannot share it with a writer even when their ranges are apart.
            const overlaps = (!canShareInPlace && owner !== this.id) || (BigInt(lo) < end && start < BigInt(hi))
            if ((exclusive || writer) && overlaps) fail(WOULD_BLOCK)
          }
        }
        if (op === 'range_test') return 0
      }

      // Replace just the requested interval, preserving both outside pieces.
      const ranges = []
      for (const [lo, hi, writer] of previous?.ranges ?? []) {
        if (hi <= start || end <= lo) ranges.push([lo, hi, writer])
        else {
          if (lo < start) ranges.push([lo, start, writer])
          if (end < hi) ranges.push([end, hi, writer])
        }
      }
      if (op !== 'range_unlock') ranges.push([start, end, exclusive])
      const {file} = descriptor
      if (previous) await file.contents.publish()
      if (op !== 'range_unlock') await file.contents.refresh()
      let next
      if (ranges.length) {
        const encoded = ranges.map(([lo, hi, writer]) => [String(lo), String(hi), writer])
        const name = prefix + JSON.stringify([crypto.randomUUID(), this.id, encoded])
        next = {name, ranges, release: await acquireLock(name, {})}
      }
      descriptor.ranges = next
      await previous?.release()
      return 0
    })
  }

  async lock(descriptor, flags) {
    const {key, file} = descriptor
    const mode = flags & LOCK_SHARED ? 'shared' : flags & LOCK_EXCLUSIVE ? 'exclusive' : null
    if (descriptor.lock?.mode === mode) return 0
    if (descriptor.lock) {
      await file.contents.publish() // The next holder must see these writes.
      await descriptor.lock.release()
      descriptor.lock = null
    }
    if (!mode) return 0
    const release = await acquireLock('opfs:/' + await this.lockPath(key), {mode, ifAvailable: !!(flags & LOCK_NO_WAIT)})
    if (!release) fail(WOULD_BLOCK)
    descriptor.lock = {mode, release}
    await file.contents.refresh()
    return 0
  }

  // Requests on a path.
  async pathRequest(op, path, data, at) {
    if (op === 'resolve') return this.reply(encoder.encode(await this.resolve(path)))
    if (op === 'mkdirs') return this.makeDirectories(path)
    if (op === 'tree') return this.removeTree(path)

    const {parent, name, key} = await this.locate(path)
    switch (op) {
      case 'stat': {
        const entry = name ? await find(parent, name) : parent
        if (entry.kind === 'directory') return this.stat(key, null)
        await this.open.get(key)?.contents.publish()
        return this.stat(key, await entry.getFile())
      }
      case 'syncdir':
        if (name) await directory(parent, name)
        return 0
      case 'list': {
        const names = []
        const target = name ? await directory(parent, name) : parent
        for await (const [child, entry] of target.entries()) names.push([child, entry.kind === 'file' ? 'f' : 'd'])
        names.sort(([a], [b]) => a < b ? -1 : 1)
        return this.reply(encoder.encode(names.map(([child, kind]) => kind + child).join('\0')))
      }
    }

    if (!name) fail(IS_DIR)
    switch (op) {
      case 'read':
        return this.reply(await this.read(key, await regular(parent, name)))
      case 'write':
        await this.replace(key, await regular(parent, name, true), data)
        return 0
      case 'open': return this.openFile(parent, name, key, at)
      case 'mkdir':
        if (await exists(parent, name)) fail(EXISTS)
        await directory(parent, name, true)
        return 0
      case 'remove': {
        const file = this.open.get(key)
        if (!file) this.requireClosed(key)
        const bytes = await file?.contents.read(0, Infinity)
        await file?.contents.close()
        try { await parent.removeEntry(name) } catch (error) {
          // Another tab is using it, so this tab's descriptors stay on the path.
          if (file) file.contents = await openContents(file.handle)
          throw error
        }
        if (file) {
          this.open.delete(key)
          file.deleted = true
          file.contents = new DeletedFile(bytes)
        }
        return 0
      }
      case 'copy': {
        const source = await find(parent, name)
        const target = await this.locate(decoder.decode(data))
        if (!target.name || source.kind === 'directory') fail(IS_DIR)
        if (key === target.key) fail(INVALID)
        if (at && await exists(target.parent, target.name)) fail(EXISTS)
        return this.copyFile(source, key, target)
      }
      case 'rename': return this.rename(parent, name, key, await this.locate(decoder.decode(data)))
      default: fail(INVALID)
    }
  }

  async openFile(parent, name, key, flags) {
    if ((flags & EXCLUSIVE) && await exists(parent, name)) fail(EXISTS)
    let file = this.open.get(key)
    if (!file) {
      const handle = await regular(parent, name, !!(flags & CREATE))
      file = {handle, contents: await openContents(handle), descriptors: 0}
    }
    this.open.set(key, file)
    if (flags & TRUNCATE) await file.contents.truncate(0)
    file.descriptors++
    this.descriptors.set(this.nextDescriptor, {key, file, flags, position: 0})
    return this.nextDescriptor++
  }

  // The current bytes of a path, including writes made through a descriptor.
  async read(key, handle) {
    const open = this.open.get(key)
    return open ? open.contents.read(0, Infinity) : contents(await handle.getFile())
  }

  // Replace a whole file. If it is closed, a failed write leaves the old contents in place.
  async replace(key, handle, data) {
    const open = this.open.get(key)
    if (open) {
      await open.contents.truncate(0)
      await open.contents.write(data, 0)
      await open.contents.sync()
      return
    }
    const writer = await handle.createWritable()
    try {
      await writer.write(data)
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
  }

  async copyFile(source, key, target) {
    const bytes = await this.read(key, source)
    await this.replace(target.key, await regular(target.parent, target.name, true), bytes)
    return bytes.length
  }

  async copyDirectory(source, target) {
    const parent = await directory(target.parent, target.name, true)
    for await (const [name, entry] of source.entries()) {
      const child = {parent, name, key: `${target.key}/${name}`}
      if (entry.kind === 'directory') await this.copyDirectory(entry, child)
      else await this.copyFile(entry, null, child)
    }
  }

  async rename(parent, name, key, target) {
    const source = await find(parent, name)
    if (!target.name) fail(IS_DIR)
    if (key === target.key) return 0
    if (target.key.startsWith(key + '/')) fail(INVALID)
    this.requireClosed(key)
    const replacing = await exists(target.parent, target.name)
    if (replacing && source.kind === 'directory') fail(EXISTS)
    if (!replacing && source.move) {
      await source.move(target.parent, target.name)
      return 0
    }
    if (source.kind === 'directory') await this.copyDirectory(source, target)
    else await this.copyFile(source, key, target)
    await parent.removeEntry(name, {recursive: true})
    return 0
  }

  async removeTree(path) {
    try {
      const {parent, name, key} = await this.locate(path)
      if (!name) fail(IS_DIR)
      this.requireClosed(key)
      await parent.removeEntry(name, {recursive: true})
    } catch (error) {
      if (statusOf(error) !== NOT_FOUND) throw error
    }
    return 0
  }

  async makeDirectories(path) {
    try {
      const {parent, name} = await this.locate(path, true)
      if (name) await directory(parent, name, true)
    } catch (error) {
      if (statusOf(error) === NOT_DIR) fail(EXISTS)
      throw error
    }
    return 0
  }

  // Moving a path or deleting a tree requires all affected files to be closed.
  requireClosed(key) {
    for (const path of this.open.keys()) {
      if (path === key || path.startsWith(key + '/')) fail(WOULD_BLOCK)
    }
  }

  // `file` is null for a directory.
  stat(key, file) {
    // OPFS has no inodes, so hash the path (FNV-1a).
    let inode = 2166136261
    for (const byte of encoder.encode(key)) inode = Math.imul(inode ^ byte, 16777619)
    this.meta = [file ? 0n : 1n, BigInt(file?.lastModified ?? 0) * 1000000n, BigInt(inode >>> 0)]
    return file?.size ?? 0
  }

  // Find a path's parent directory. The path itself may not exist yet.
  async locate(path, create = false) {
    if (!path || path.includes('\0')) fail(INVALID)
    const parts = []
    for (const part of path.split('/')) {
      if (!part || part === '.') continue
      if (part !== '..') parts.push(part)
      else if (!parts.pop()) fail(DENIED)
    }
    const key = parts.join('/'), name = parts.pop()
    let parent = this.root
    for (const part of parts) parent = await directory(parent, part, create)
    return {parent, name, key}
  }

  // Normalize a path against what exists. Missing names are allowed at the end.
  async resolve(path) {
    if (!path || path.includes('\0')) fail(NOT_FOUND)
    const parts = [], parents = []
    let current = this.root // null once a name is missing
    for (const part of path.split('/')) {
      if (!part || part === '.') continue
      if (current?.kind === 'file') fail(NOT_DIR)
      if (part === '..') {
        if (!current) fail(NOT_FOUND)
        if (parts.pop()) current = parents.pop()
        continue
      }
      parents.push(current)
      parts.push(part)
      if (!current) continue
      try { current = await find(current, part) }
      catch (error) {
        if (statusOf(error) !== NOT_FOUND) throw error
        current = null
      }
    }
    if (current?.kind === 'file' && /\/\.?$/.test(path)) fail(NOT_DIR)
    return '/' + parts.join('/')
  }
}

const contents = async blob => new Uint8Array(await blob.arrayBuffer())

async function directory(parent, name, create = false) {
  try { return await parent.getDirectoryHandle(name, {create}) }
  catch (error) { if (error.name === 'TypeMismatchError') fail(NOT_DIR); throw error }
}
async function regular(parent, name, create = false) {
  try { return await parent.getFileHandle(name, {create}) }
  catch (error) { if (error.name === 'TypeMismatchError') fail(IS_DIR); throw error }
}
async function find(parent, name) {
  try { return await parent.getFileHandle(name) }
  catch (error) { if (error.name === 'TypeMismatchError') return parent.getDirectoryHandle(name); throw error }
}
async function exists(parent, name) {
  try { await find(parent, name); return true }
  catch (error) { if (statusOf(error) === NOT_FOUND) return false; throw error }
}

if (globalThis.name === WORKER && !globalThis.document) serve()
