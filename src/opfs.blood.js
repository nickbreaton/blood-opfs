// Connects Blood's std.sys.Fs to the browser's Origin Private File System.
// Every OPFS call is asynchronous. JSPI pauses Blood until each one finishes.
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

/**
 * Start a Blood module with `directory` as its `/`.
 *
 * Returns the module's exports. Each exported function returns a promise. Wait
 * for one call to finish before starting the next.
 */
export async function mount(module, directory, imports = {}) {
  if (!WebAssembly.Suspending || !WebAssembly.promising) {
    throw new Error('This browser does not support WebAssembly JSPI.')
  }
  const files = new FileSystem(directory)
  let memory
  const bytes = (ptr, len) => new Uint8Array(memory.buffer, ptr, len)
  const env = {
    ...imports,
    opfs_request: new WebAssembly.Suspending(async (op, opLen, path, pathLen, data, dataLen, fd, at, len) => {
      try {
        return BigInt(await files.request(
          decoder.decode(bytes(op, opLen)),
          decoder.decode(bytes(path, pathLen)),
          // Copy, because WebKit writes a view's whole buffer to the file.
          bytes(data, dataLen).slice(), fd, BigInt.asUintN(64, at), BigInt.asUintN(64, len),
        ))
      } catch (error) { return BigInt(statusOf(error)) }
    }),
    opfs_take(ptr, len) {
      bytes(ptr, len).set(files.output)
      files.output = null
    },
    opfs_meta(field) {
      return field === 3 ? BigInt(crypto.getRandomValues(new Uint32Array(1))[0]) : files.meta[field]
    },
  }
  const {exports} = await WebAssembly.instantiate(module, {env})
  memory = exports.memory
  exports.__wasm_call_ctors?.()
  return Object.fromEntries(Object.entries(exports).map(([name, value]) =>
    [name, typeof value === 'function' ? WebAssembly.promising(value) : value]))
}

/**
 * One file with open descriptors. OPFS publishes writes only when a stream
 * closes, so `commit` closes it before anything reads the file.
 */
class OpenFile {
  descriptors = 0
  constructor(handle, size) {
    this.handle = handle
    this.size = size
  }
  async change(command, size) {
    if (!this.handle) {
      // Unlinked descriptors keep their private contents until the last close.
      const bytes = new Uint8Array(size)
      bytes.set(await contents(this.snapshot.slice(0, size)))
      if (command.type === 'write') bytes.set(command.data, command.position)
      this.snapshot = new File([bytes], this.snapshot.name)
      this.size = size
      return
    }
    this.snapshot = null
    this.writer ??= await this.handle.createWritable({keepExistingData: true})
    await this.writer.write(command)
    this.size = size
  }
  write(data, position) {
    return this.change({type: 'write', position, data}, Math.max(this.size, position + data.length))
  }
  truncate(size) {
    return this.change({type: 'truncate', size}, size)
  }
  async commit() {
    const writer = this.writer
    this.writer = null
    await writer?.close()
  }
  async file() {
    await this.commit()
    return this.snapshot ??= await this.handle.getFile()
  }
  // Another tab may have changed the file.
  async refresh() {
    if (!this.handle) return
    await this.commit()
    this.snapshot = null
    this.size = (await this.file()).size
  }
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
  open = new Map() // normalized path -> OpenFile
  descriptors = new Map() // number -> {key, file, flags, position, lock}
  nextDescriptor = 10
  output = null // bytes waiting for opfs_take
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
    const slice = async (start, end) => this.reply(await contents((await file.file()).slice(start, end)))
    switch (op) {
      case 'close':
        this.descriptors.delete(fd)
        if (--file.descriptors === 0 && this.open.get(key) === file) this.open.delete(key)
        try { await file.commit() } finally {
          await descriptor.lock?.release()
          await descriptor.ranges?.release()
        }
        return 0
      case 'lock': return this.lock(descriptor, at)
      case 'stat': return this.stat(key, await file.file())
      case 'sync': await file.commit(); return 0
      case 'read': // the whole file
        if (!(flags & READ)) fail(DENIED)
        return slice(0)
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
        if (flags & APPEND) descriptor.position = file.size
        await file.write(data, descriptor.position)
        descriptor.position += data.length
        return data.length
      case 'patch': // write at an offset
        if (!(flags & WRITE)) fail(DENIED)
        if (flags & APPEND) fail(INVALID)
        await file.write(data, at)
        return data.length
      case 'truncate':
        if (!(flags & WRITE)) fail(DENIED)
        await file.truncate(at)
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
          const [, ranges] = JSON.parse(name.slice(prefix.length))
          for (const [lo, hi, writer] of ranges) {
            if ((exclusive || writer) && BigInt(lo) < end && start < BigInt(hi)) fail(WOULD_BLOCK)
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
      if (previous) await file.commit()
      if (op !== 'range_unlock') await file.refresh()
      let next
      if (ranges.length) {
        const encoded = ranges.map(([lo, hi, writer]) => [String(lo), String(hi), writer])
        const name = prefix + JSON.stringify([crypto.randomUUID(), encoded])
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
      await file.commit() // The next holder must see these writes.
      await descriptor.lock.release()
      descriptor.lock = null
    }
    if (!mode) return 0
    const release = await acquireLock('opfs:/' + await this.lockPath(key), {mode, ifAvailable: !!(flags & LOCK_NO_WAIT)})
    if (!release) fail(WOULD_BLOCK)
    descriptor.lock = {mode, release}
    await file.refresh()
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
        return this.stat(key, await this.read(key, entry))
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
        return this.reply(await contents(await this.read(key, await regular(parent, name))))
      case 'write':
        await this.replace(key, await regular(parent, name, true), data)
        return 0
      case 'open': return this.openFile(parent, name, key, at)
      case 'mkdir':
        if (await exists(parent, name)) fail(EXISTS)
        await directory(parent, name, true)
        return 0
      case 'remove': {
        // Keep open descriptors usable after the path is removed.
        const file = this.open.get(key)
        if (!file) this.requireClosed(key)
        const snapshot = file && await file.file()
        const detached = file && new File([await contents(snapshot)], name, {lastModified: snapshot.lastModified})
        await parent.removeEntry(name)
        if (file) {
          this.open.delete(key)
          file.handle = null
          file.snapshot = detached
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
      file = new OpenFile(handle, (await handle.getFile()).size)
    }
    if (flags & TRUNCATE) await file.truncate(0)
    this.open.set(key, file)
    file.descriptors++
    this.descriptors.set(this.nextDescriptor, {key, file, flags, position: 0})
    return this.nextDescriptor++
  }

  // The current File for a path, including writes made through a descriptor.
  read(key, handle) {
    return this.open.get(key)?.file() ?? handle.getFile()
  }

  // Replace a whole file. A failed write leaves the old contents in place.
  async replace(key, handle, data) {
    const open = this.open.get(key)
    await open?.commit()
    const writer = await handle.createWritable()
    try {
      await writer.write(data)
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
    await open?.refresh()
  }

  async copyFile(source, key, target) {
    const file = await this.read(key, source)
    await this.replace(target.key, await regular(target.parent, target.name, true), file)
    return file.size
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
