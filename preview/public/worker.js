// Dedicated worker host for the Blood Web SPA.
// The WASM app owns all UI, state, filesystem, HTTP, and Git logic. This file only:
//   1. loads the embedded OPFS runtime from app.wasm,
//   2. provides fetch and image Blob URLs,
//   3. invokes the bw_* exports and forwards BWOP patch frames to the page.

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const HOST_HTTP_ERROR = -1n
const PROGRESS_MIN_BYTES = 65536
const initialMobile = new URL(self.location.href).searchParams.get('mobile') === '1'

const wasmModulePromise = WebAssembly.compileStreaming(fetch('app.wasm'))
const opfsRuntimePromise = wasmModulePromise.then(async (module) => {
  // Extraction instance: only used to read the embedded mount.js source from the data section.
  const stubs = new WebAssembly.Instance(module, {
    env: {
      opfs_request: () => 0n,
      opfs_take() {},
      opfs_meta: () => 0n,
      viewer_image_url: () => 0n,
      viewer_http: () => 0n,
      viewer_http_len: () => 0n,
      viewer_http_take() {},
    },
  }).exports
  const sourcePointer = stubs.opfs_js_ptr()
  const sourceLength = stubs.opfs_js_len()
  const source = decoder.decode(new Uint8Array(stubs.memory.buffer, sourcePointer, sourceLength))
  return import(URL.createObjectURL(new Blob([source], {type: 'text/javascript'})))
})

let wasmApi = null
let pendingHttpResponse = new Uint8Array(0)

function wasmMemory(pointer, length) {
  return new Uint8Array(wasmApi.memory.buffer, pointer, length)
}

function encodeText(text) {
  return encoder.encode(text)
}

function parseHeaderLines(headerText) {
  const headers = new Headers()
  for (const line of headerText.split('\n')) {
    const separator = line.indexOf(': ')
    if (separator > 0) headers.append(line.slice(0, separator), line.slice(separator + 2))
  }
  return headers
}

// Streams a response so large pack downloads can report transfer progress while the
// Blood JSPI call is suspended. Returns the complete body for the host import.
//
// Git Smart HTTP transfers one compressed pack of objects and exposes no per-file or
// per-object progress stream, so the only live metric available here is bytes received
// (plus Content-Length when the proxy exposes it).
async function readResponseBody(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return new Uint8Array(await response.arrayBuffer())
  }
  const headerLength = Number(response.headers.get('content-length'))
  const total = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : 0
  const reader = response.body.getReader()
  const chunks = []
  let loaded = 0
  let lastReported = 0
  let reported = false
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    const now = performance.now()
    if ((!reported && loaded >= PROGRESS_MIN_BYTES) || (reported && now - lastReported >= 80)) {
      reported = true
      lastReported = now
      postMessage({type: 'http-progress', loaded, total})
    }
  }
  const body = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

// Blob snapshots the borrowed WASM bytes synchronously. Once delivered,
// the image hook owns the URL and revokes it when the preview changes.
function createImageUrl(bytesPtr, bytesLen, mimePtr, mimeLen, outPtr, outLen) {
  let url
  try {
    const type = decoder.decode(wasmMemory(mimePtr, mimeLen))
    url = URL.createObjectURL(new Blob([wasmMemory(bytesPtr, bytesLen)], {type}))
    const {read, written} = encoder.encodeInto(url, wasmMemory(outPtr, outLen))
    if (read === url.length) return BigInt(written)
  } catch {
    // Return zero so Blood can display a preview error.
  }
  if (url) URL.revokeObjectURL(url)
  return 0n
}

// Thin fetch bridge for app/http.blood. URL validation, Smart HTTP framing, branch
// selection, shallow parsing, and pack extraction all live in Blood.
const hostImports = {
  viewer_image_url: createImageUrl,
  viewer_http: new WebAssembly.Suspending(async (
    methodPtr, methodLen, urlPtr, urlLen, headersPtr, headersLen, bodyPtr, bodyLen,
  ) => {
    const method = decoder.decode(wasmMemory(methodPtr, methodLen))
    const url = decoder.decode(wasmMemory(urlPtr, urlLen))
    const headerText = decoder.decode(wasmMemory(headersPtr, headersLen))
    const body = wasmMemory(bodyPtr, bodyLen).slice()
    const init = {method, headers: parseHeaderLines(headerText), credentials: 'omit'}
    if (body.length > 0 && method !== 'GET' && method !== 'HEAD') init.body = body
    try {
      const response = await fetch(url, init)
      pendingHttpResponse = await readResponseBody(response)
      return BigInt(response.status)
    } catch (error) {
      pendingHttpResponse = encodeText(String(error?.message || error))
      return HOST_HTTP_ERROR
    }
  }),
  viewer_http_len: () => BigInt(pendingHttpResponse.length),
  viewer_http_take: (pointer, length) => {
    if (length > 0) wasmMemory(pointer, length).set(pendingHttpResponse.subarray(0, length))
  },
}

async function createWorkerSession() {
  const runtime = await opfsRuntimePromise
  const module = await wasmModulePromise
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('repositories', {create: true})
  const instance = await runtime.openInstance(module, root, {persist: true, maxOpenFiles: 0, imports: hostImports})
  const {api, invoke} = instance
  wasmApi = api

  let outputCapacity = 65536
  let outputPointer = api.blood_alloc(outputCapacity, 16) >>> 0
  let inputCapacity = 65536
  let inputPointer = api.blood_alloc(inputCapacity, 16) >>> 0
  const initialState = encodeText(initialMobile ? 'mobile' : 'desktop')
  const initialStateLength = writeInput(initialState)
  const handle = await invoke(api.bw_open, inputPointer, initialStateLength)

  function ensureInputCapacity(needed) {
    if (needed <= inputCapacity) return
    api.blood_free(inputPointer, inputCapacity)
    inputCapacity = Math.max(needed, inputCapacity * 2)
    inputPointer = api.blood_alloc(inputCapacity, 16) >>> 0
  }

  function writeInput(bytes) {
    ensureInputCapacity(Math.max(bytes.length, 1))
    if (bytes.length > 0) new Uint8Array(api.memory.buffer, inputPointer, bytes.length).set(bytes)
    return bytes.length
  }

  // Calls one bw_* export, growing the output buffer and replaying with bw_flush if needed.
  async function callOutput(exportCall) {
    let needed = (await exportCall(outputPointer, outputCapacity)) >>> 0
    if (needed > outputCapacity) {
      api.blood_free(outputPointer, outputCapacity)
      outputCapacity = Math.max(needed, outputCapacity * 2)
      outputPointer = api.blood_alloc(outputCapacity, 16) >>> 0
      needed = (await invoke(api.bw_flush, handle, outputPointer, outputCapacity)) >>> 0
    }
    return new Uint8Array(api.memory.buffer, outputPointer, needed).slice()
  }

  function sendPatch(frame) {
    // A 16-byte BWOP header with no ops or commands means nothing changed.
    if (frame.byteLength > 16) postMessage({type: 'patch', bytes: frame.buffer}, [frame.buffer])
  }

  async function notifyHost(kind, reqId, bytes) {
    const length = writeInput(bytes)
    const frame = await callOutput((pointer, capacity) =>
      invoke(api.bw_notify, handle, kind, reqId, inputPointer, length, pointer, capacity))
    sendPatch(frame)
  }

  async function handleEvent(slot, kind, payload) {
    const bytes = encodeText(payload ?? '')
    const length = writeInput(bytes)
    const frame = await callOutput((pointer, capacity) =>
      invoke(api.bw_event, handle, slot, inputPointer, length, pointer, capacity))
    sendPatch(frame)
  }

  const initialFrame = await callOutput((pointer, capacity) => invoke(api.bw_mount, handle, pointer, capacity))
  sendPatch(initialFrame)
  instance.endRun()

  return async (message) => {
    try {
      if (message.type === 'event') {
        await handleEvent(message.slot, message.kind, message.payload)
      } else if (message.type === 'notify') {
        const bytes = typeof message.payload === 'string' ? encodeText(message.payload) : message.payload
        await notifyHost(message.kind, message.reqId, bytes)
      }
    } finally {
      instance.endRun()
    }
  }
}

const ready = createWorkerSession()
let messageQueue = Promise.resolve()
onmessage = ({data}) => {
  messageQueue = messageQueue.then(async () => {
    try {
      const handleMessage = await ready
      await handleMessage(data)
    } catch (error) {
      console.error(error)
    }
  })
}
