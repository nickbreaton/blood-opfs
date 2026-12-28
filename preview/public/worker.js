import {openInstance} from './opfs.blood.js'

const module = await WebAssembly.compileStreaming(fetch('app.wasm'))
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytes = (ptr, len) => new Uint8Array(api.memory.buffer, ptr, len)
const text = (ptr, len) => decoder.decode(bytes(ptr, len))

// Only one Blood call runs at a time. JSPI lets Blood pull one chunk at a time
// without keeping a second copy of the entire pack in JavaScript.
let response, reader, chunk

// Events wait in this stream until Blood asks for the next one.
let event
const events = new ReadableStream({
  start(queue) {
    onmessage = ({data}) => queue.enqueue({...data, payload: encoder.encode(data.payload ?? '')})
  },
}).getReader()

const imports = {
  view_next_event: new WebAssembly.Suspending(async () => {
    endRun() // Close the files opened by the previous event.
    event = (await events.read()).value
    return BigInt(event.payload.length)
  }),
  view_event_kind: () => event.kind,
  view_event_id: () => event.id,
  view_event_take(ptr, len) { bytes(ptr, len).set(event.payload) },
  view_patch(ptr, len) {
    const patch = bytes(ptr, len).slice().buffer
    postMessage({type: 'patch', bytes: patch}, [patch])
  },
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

// Blood runs one long loop and waits here between events.
const mobile = new URL(location.href).searchParams.get('mobile') === '1'
await invoke(api.run, mobile ? 1 : 0)
