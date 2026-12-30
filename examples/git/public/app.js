import {createHost} from './blood-dom.js'
import {BloodOpfs} from './opfs.blood.js'

// Built-in Blood Web commands and notifications this app uses.
const CLIENT_COMMAND = Object.freeze({TIMEOUT: 2, PORT: 30})
const HOST_NOTIFY = Object.freeze({TIMEOUT: 2})
// This app's own notifications, for downloads.
const HTTP_CHUNK = 1001, HTTP_END = 1002
const DOM_EVENT = 0

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytes = (ptr, len) => new Uint8Array(blood.memory.buffer, ptr, len)
const text = (ptr, len) => decoder.decode(bytes(ptr, len))

// ---------------------------------------------------------------------------
// DOM: Blood Web applies patches and reports events
// ---------------------------------------------------------------------------

// Events wait in this stream until Blood asks for the next one.
let sendEvent
const events = new ReadableStream({
  start(queue) {
    sendEvent = (kind, id, payload = '') =>
      queue.enqueue({kind, id, payload: typeof payload === 'string' ? encoder.encode(payload) : payload})
  },
}).getReader()

// Browsers outline some clicked elements too, so track whether the keyboard is in use.
const {classList} = document.documentElement
addEventListener('keydown', event => { if (event.key === 'Tab') classList.add('keyboard') }, true)
addEventListener('pointerdown', () => classList.remove('keyboard'), true)

function releaseImage(image) {
  const url = image.getAttribute('src')
  image.removeAttribute('src')
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url)
}

function syncModal(dialog) {
  const visible = dialog.dataset.visible === 'true'
  if (visible && !dialog.open) {
    dialog.showModal()
    const log = dialog.querySelector('#log')
    if (log) log.scrollTop = 0
  } else if (!visible && dialog.open) {
    dialog.close()
  }
}

window.__bw_hooks = {
  modal: {
    mounted(dialog, ctx) {
      dialog.addEventListener('cancel', event => {
        event.preventDefault()
        ctx.push('cancel')
      })
      syncModal(dialog)
    },
    updated: syncModal,
  },
  imagePreview: {
    mounted(image, ctx) {
      image.onerror = () => {
        const url = image.getAttribute('src')
        if (!url) return
        releaseImage(image)
        ctx.push('error', url)
      }
    },
    onPort(image, url) {
      releaseImage(image)
      if (url) image.src = url
    },
    destroyed: releaseImage,
  },
}

// Blood Web's mountWasm handles commands itself, but it only accepts modules
// without imports. This app imports OPFS, so it handles the two it uses.
function deliverPort(message) {
  const separator = message.indexOf('\n')
  const element = document.getElementById(message.slice(0, separator))
  const data = message.slice(separator + 1)
  const hook = host.activeHooks.get(element)
  if (hook?.mounted && hook.hook?.onPort) return hook.hook.onPort(element, data, hook.ctx)
  // A missing or unmounted preview cannot take ownership of the image URL.
  if (data.startsWith('blob:')) return URL.revokeObjectURL(data)
  if (!element) return
  if (data === 'top') element.scrollTop = 0
  if (data === 'end') element.scrollLeft = element.scrollWidth
}

function handleClientCommand(kind, reqId, payload) {
  const value = decoder.decode(payload)
  if (kind === CLIENT_COMMAND.TIMEOUT) {
    setTimeout(() => sendEvent(HOST_NOTIFY.TIMEOUT, reqId), Number(value))
  } else if (kind === CLIENT_COMMAND.PORT) {
    deliverPort(value)
  }
}

const host = createHost(document.body,
  (slot, kind, payload) => sendEvent(DOM_EVENT, slot, payload),
  document, handleClientCommand, sendEvent)

// ---------------------------------------------------------------------------
// Functions Blood calls. `Suspending` pauses Blood until the promise resolves.
// ---------------------------------------------------------------------------

// Sends one event: the next chunk, or how the download ended.
const downloads = new Map()
async function readChunk(id) {
  const download = downloads.get(id)
  let chunk, problem = ''
  try {
    const response = await download.response
    download.reader ??= response.body.getReader()
    if (response.ok) chunk = (await download.reader.read()).value
    else problem = String(response.status)
  } catch { problem = '0' }
  // A cancelled download has nothing left to report.
  if (downloads.get(id) !== download) return
  if (chunk) return sendEvent(HTTP_CHUNK, id, chunk)
  download.abort.abort()
  downloads.delete(id)
  sendEvent(HTTP_END, id, problem)
}

const FRAME_MS = 12
let event, lastPause = 0

const imports = {
  view_next_event: new WebAssembly.Suspending(async () => {
    event = (await events.read()).value
    lastPause = performance.now()
    return BigInt(event.payload.length)
  }),
  view_event_kind: () => event.kind,
  view_event_id: () => event.id,
  view_event_take(ptr, len) { bytes(ptr, len).set(event.payload) },
  view_patch(ptr, len) {
    host.apply(bytes(ptr, len).slice())
    document.documentElement.style.visibility = 'visible'
  },
  view_confirm: (ptr, len) => Number(confirm(text(ptr, len))),
  // Long loops call this often. It only pauses once a frame's worth of work is done.
  view_let_page_update: new WebAssembly.Suspending(() => {
    if (performance.now() - lastPause < FRAME_MS) return
    return new Promise(resolve => setTimeout(resolve)).then(() => { lastPause = performance.now() })
  }),
  view_http_start(id, url, urlLen, options, optionsLen, body, bodyLen) {
    const abort = new AbortController()
    const init = {...JSON.parse(text(options, optionsLen)), signal: abort.signal}
    if (bodyLen) init.body = bytes(body, bodyLen).slice()
    downloads.set(id, {abort, response: fetch(text(url, urlLen), init)})
    readChunk(id)
  },
  view_http_read: id => { readChunk(id) },
  view_http_cancel(id) {
    downloads.get(id)?.abort.abort()
    downloads.delete(id)
  },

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

const module = await WebAssembly.compileStreaming(fetch('app.wasm'))
const root = await navigator.storage.getDirectory()
const directory = await root.getDirectoryHandle('repositories', {create: true})
const opfs = new BloodOpfs(directory)
const instance = await WebAssembly.instantiate(module, {
  env: {...imports, ...opfs.env},
})
opfs.attach(instance)
const blood = instance.exports

// Blood draws the page, then waits here for events until it closes.
blood.__wasm_call_ctors?.()
await WebAssembly.promising(blood.run)()
