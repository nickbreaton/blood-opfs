import {createHost} from './blood-dom.js'
import {BloodOpfs} from './opfs.blood.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytes = (ptr, len) => new Uint8Array(blood.memory.buffer, ptr, len)

// Events wait in this stream until Blood asks for the next one.
let sendEvent
const events = new ReadableStream({
  start(queue) {
    sendEvent = (id, payload = '') =>
      queue.enqueue({id, payload: typeof payload === 'string' ? encoder.encode(payload) : payload})
  },
}).getReader()

// Browsers outline some clicked elements too, so track whether the keyboard is in use.
const {classList} = document.documentElement
addEventListener('pointerdown', () => classList.remove('keyboard'), true)
addEventListener('keydown', event => {
  if (event.key === 'Tab') classList.add('keyboard')
  // Enter runs the SQL. Shift+Enter adds a line.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.target.id === 'sql') {
    event.preventDefault()
    event.target.form.querySelector('button:enabled')?.click()
  }
}, true)

const host = createHost(document.body, (slot, kind, payload) => sendEvent(slot, payload), document, () => {}, () => {})

// Functions Blood calls. `Suspending` pauses Blood until the promise resolves.
let event
const imports = {
  page_next_event: new WebAssembly.Suspending(async () => {
    event = (await events.read()).value
    return BigInt(event.payload.length)
  }),
  page_event_id: () => event.id,
  page_event_take(ptr, len) { bytes(ptr, len).set(event.payload) },
  page_patch(ptr, len) {
    host.apply(bytes(ptr, len).slice())
    document.documentElement.style.visibility = 'visible'
  },
  // Hidden tabs do not paint, so a timer keeps the work going there.
  page_paint: new WebAssembly.Suspending(() => new Promise(resolve => {
    requestAnimationFrame(() => setTimeout(resolve))
    setTimeout(resolve, 100)
  })),
  page_confirm: (ptr, len) => Number(confirm(decoder.decode(bytes(ptr, len)))),
  page_now: () => performance.now(),
  page_wall: () => Date.now(),
}

const module = await WebAssembly.compileStreaming(fetch('app.wasm'))
const root = await navigator.storage.getDirectory()
const directory = await root.getDirectoryHandle('sqlite', {create: true})
const opfs = new BloodOpfs(directory)
const instance = await WebAssembly.instantiate(module, {
  env: {...imports, ...opfs.env},
})
opfs.attach(instance)
const blood = instance.exports

// Blood draws the page, then waits here for events until it closes.
blood.__wasm_call_ctors?.()
await WebAssembly.promising(blood.run)()
