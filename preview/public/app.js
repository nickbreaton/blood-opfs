import {createHost} from './blood-dom.js'

// Built-in Blood Web commands and notifications used by the worker host.
const CLIENT_COMMAND = Object.freeze({TIMEOUT: 2, MATCH_MEDIA: 11, PORT: 30})
const HOST_NOTIFY = Object.freeze({TIMEOUT: 2, MEDIA: 7})

const decoder = new TextDecoder()
const initialMobile = matchMedia('(max-width:680px),(max-height:480px)').matches
const worker = new Worker(`worker.js?mobile=${initialMobile ? '1' : '0'}`, {type: 'module'})
const DOM_EVENT = 0
const postEvent = (slot, kind, payload) => worker.postMessage({kind: DOM_EVENT, id: slot, payload})
const postNotify = (kind, reqId, payload) => worker.postMessage({kind, id: reqId, payload})
let resolveFirstPatch
const firstPatchApplied = new Promise((resolve) => { resolveFirstPatch = resolve })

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

// createHost applies DOM patches. The worker adapter routes Cmds.port
// to the target element after the patch, as mountWasm does on the main thread.
function deliverPort(message) {
  const separator = message.indexOf('\n')
  const element = document.getElementById(message.slice(0, separator))
  const data = message.slice(separator + 1)
  const hook = host.activeHooks.get(element)
  if (hook?.mounted && hook.hook?.onPort) return hook.hook.onPort(element, data, hook.ctx)
  // A missing or unmounted preview cannot take ownership of the worker's URL.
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
    setTimeout(() => postNotify(HOST_NOTIFY.TIMEOUT, reqId), Number(value))
  } else if (kind === CLIENT_COMMAND.MATCH_MEDIA) {
    const query = matchMedia(value)
    const reply = () => postNotify(HOST_NOTIFY.MEDIA, reqId, query.matches ? '1' : '0')
    query.addEventListener('change', reply)
    reply()
  } else if (kind === CLIENT_COMMAND.PORT) {
    deliverPort(value)
  }
}

const host = createHost(document.body, postEvent, document, handleClientCommand, postNotify)

worker.onmessage = ({data}) => {
  const progress = document.getElementById('status-progress')
  if (progress) progress.textContent = data.progress ?? ''
  if (data.type !== 'patch') return
  host.apply(new Uint8Array(data.bytes))
  document.documentElement.style.visibility = 'visible'
  resolveFirstPatch()
}

await firstPatchApplied
