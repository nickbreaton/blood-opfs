import {openInstance} from './opfs.blood.js'

const module = await WebAssembly.compileStreaming(fetch('app.wasm'))
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytes = (ptr, len) => new Uint8Array(api.memory.buffer, ptr, len)
const text = (ptr, len) => decoder.decode(bytes(ptr, len))

// Only one Blood call runs at a time. JSPI lets Blood pull one chunk at a time
// without keeping a second copy of the entire pack in JavaScript.
let response, reader, chunk
const imports = {
  view_http_request: new WebAssembly.Suspending(async (url, urlLen, options, optionsLen, body, bodyLen) => {
    try {
      const init = JSON.parse(text(options, optionsLen))
      if (bodyLen) init.body = bytes(body, bodyLen)
      response = await fetch(text(url, urlLen), init)
      reader = response.body?.getReader()
      return BigInt(response.status)
    } catch { return -1n }
  }),
  view_http_length() {
    const size = Number(response.headers.get('content-length'))
    return Number.isSafeInteger(size) && size > 0 ? BigInt(size) : 0n
  },
  view_http_next: new WebAssembly.Suspending(async () => {
    try {
      chunk = (await reader?.read())?.value
      return BigInt(chunk?.length ?? 0)
    } catch { return -1n }
  }),
  view_http_take(ptr, len) {
    bytes(ptr, len).set(chunk)
    chunk = null
  },
  view_http_cancel() { reader?.cancel().catch(() => {}) },
  view_progress(ptr, len) { postMessage({progress: text(ptr, len)}) },
  view_image_url(ptr, len, mime, mimeLen, out, capacity) {
    let url
    try {
      const blob = new Blob([bytes(ptr, len)], {type: text(mime, mimeLen)})
      url = URL.createObjectURL(blob)
      const {read, written} = encoder.encodeInto(url, bytes(out, capacity))
      if (read === url.length) return BigInt(written)
    } catch { /* Blood displays the preview error. */ }
    if (url) URL.revokeObjectURL(url)
    return 0n
  },
}

const root = await navigator.storage.getDirectory()
const directory = await root.getDirectoryHandle('repositories', {create: true})
const {api, invoke, endRun} = await openInstance(module, directory, {imports, persist: true, maxOpenFiles: 0})

// Input is consumed before Blood writes the patch. Keep separate buffers
// because an export borrows both slices for the duration of the call.
function buffer() {
  let ptr = 0, capacity = 0
  return size => {
    if (size > capacity || !ptr) {
      if (ptr) api.blood_free(ptr, capacity)
      capacity = Math.max(65536, size)
      ptr = api.blood_alloc(capacity, 16) >>> 0
      if (!ptr) throw Error('Unable to allocate WASM buffer')
    }
    return [ptr, capacity]
  }
}
const input = buffer()
const output = buffer()
function write(value) {
  const data = typeof value === 'string' ? encoder.encode(value) : value
  const [ptr] = input(data.length)
  bytes(ptr, data.length).set(data)
  return [ptr, data.length]
}

const mobile = new URL(location.href).searchParams.get('mobile') === '1'
const handle = await invoke(api.bw_open, ...write(mobile ? 'mobile' : 'desktop'))

async function render(fn, ...args) {
  try {
    let [ptr, capacity] = output(0)
    const size = await invoke(fn, handle, ...args, ptr, capacity) >>> 0
    if (size > capacity) {
      // Replay the patch without repeating the user's action.
      const grown = output(size)
      ptr = grown[0]
      await invoke(api.bw_flush, handle, ...grown)
    }
    if (size) {
      const frame = bytes(ptr, size).slice().buffer
      postMessage({type: 'patch', bytes: frame}, [frame])
    }
  } finally {
    endRun()
  }
}

let queue = render(api.bw_mount)
onmessage = ({data}) => {
  queue = queue.then(() => data.type === 'event'
    ? render(api.bw_event, data.slot, ...write(data.payload ?? ''))
    : render(api.bw_notify, data.kind, data.reqId, ...write(data.payload ?? ''))
  ).catch(console.error)
}
