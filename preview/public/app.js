import {createHost} from './blood-dom.js'
import {mount} from './opfs.blood.js'

// Built-in Blood Web commands and notifications this app uses.
const CLIENT_COMMAND = Object.freeze({TIMEOUT: 2, MATCH_MEDIA: 11, PORT: 30})
const HOST_NOTIFY = Object.freeze({TIMEOUT: 2, MEDIA: 7})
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
    sendEvent = (kind, id, payload) => queue.enqueue({kind, id, payload: encoder.encode(payload ?? '')})
  },
}).getReader()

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
// without imports. This app imports OPFS, so it handles the three it uses.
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
  if (data === 'reveal') {
    const active = element.querySelector('[aria-current]')
    if (!active) return
    for (let node = active.parentElement; node && node !== element; node = node.parentElement) {
      if (node.tagName === 'DETAILS') node.open = true
    }
    active.scrollIntoView({block: 'nearest'})
  }
}

function handleClientCommand(kind, reqId, payload) {
  const value = decoder.decode(payload)
  if (kind === CLIENT_COMMAND.TIMEOUT) {
    setTimeout(() => sendEvent(HOST_NOTIFY.TIMEOUT, reqId), Number(value))
  } else if (kind === CLIENT_COMMAND.MATCH_MEDIA) {
    const query = matchMedia(value)
    const reply = () => sendEvent(HOST_NOTIFY.MEDIA, reqId, query.matches ? '1' : '0')
    query.addEventListener('change', reply)
    reply()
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

const FRAME_MS = 12
let event, lastPause = 0
let response, reader, chunk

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
  // Long loops call this often. It only pauses once a frame's worth of work is done.
  view_let_page_update: new WebAssembly.Suspending(() => {
    if (performance.now() - lastPause < FRAME_MS) return
    return new Promise(resolve => setTimeout(resolve)).then(() => { lastPause = performance.now() })
  }),
  view_progress(ptr, len) {
    const progress = document.getElementById('status-progress')
    if (progress) progress.textContent = text(ptr, len)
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
const blood = await mount(module, directory, imports)

// Blood draws the page, then waits here for events until it closes.
const mobile = matchMedia('(max-width:680px),(max-height:480px)').matches
await blood.run(mobile ? 1 : 0)
