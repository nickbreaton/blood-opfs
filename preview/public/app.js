import {createHost} from './blood-dom.js'

// Built-in Blood Web commands and notifications used by the worker host.
const CLIENT_COMMAND = Object.freeze({TIMEOUT: 2, MATCH_MEDIA: 11, PORT: 30})
const HOST_NOTIFY = Object.freeze({TIMEOUT: 2, MEDIA: 7})

const decoder = new TextDecoder()
const initialMobile = matchMedia('(max-width:680px),(max-height:480px)').matches
const worker = new Worker(`worker.js?mobile=${initialMobile ? '1' : '0'}`, {type: 'module'})
const post = (message) => worker.postMessage(message)
let resolveFirstPatch
const firstPatchApplied = new Promise((resolve) => { resolveFirstPatch = resolve })

const postEvent = (slot, kind, payload) => post({type: 'event', slot, kind, payload})

function replyToMediaQuery(reqId, queryText) {
  const query = matchMedia(queryText)
  const reply = () => post({
    type: 'notify',
    kind: HOST_NOTIFY.MEDIA,
    reqId,
    payload: query.matches ? '1' : '0',
  })
  reply()
  query.addEventListener?.('change', reply)
}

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
function deliverPort(payload) {
  const message = decoder.decode(payload)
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
  switch (kind) {
    case CLIENT_COMMAND.TIMEOUT: {
      const milliseconds = Number(decoder.decode(payload))
      setTimeout(() => post({type: 'notify', kind: HOST_NOTIFY.TIMEOUT, reqId, payload: ''}), milliseconds)
      break
    }
    case CLIENT_COMMAND.MATCH_MEDIA:
      replyToMediaQuery(reqId, decoder.decode(payload))
      break
    case CLIENT_COMMAND.PORT:
      deliverPort(payload)
      break
  }
}

function formatByteCount(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

// Progress text is transient host feedback while the worker's Blood call is suspended.
// Git's upload-pack protocol does not report individual files being downloaded, so this
// shows transfer bytes and, when available, the total/percentage of the pack response.
function updateDownloadProgress(loaded, total) {
  const target = document.getElementById('status-progress')
  if (!target) return
  let message = ` · ${formatByteCount(loaded)}`
  if (total > 0) {
    const percent = Math.min(100, Math.floor((loaded / total) * 100))
    message += ` / ${formatByteCount(total)} (${percent}%)`
  }
  target.textContent = message
}

// Clear the host-owned text before Blood applies the next patch.
function clearTransientProgress() {
  const target = document.getElementById('status-progress')
  if (target) target.textContent = ''
}

const postNotify = (kind, reqId, payload) => post({type: 'notify', kind, reqId, payload})
const host = createHost(document.body, postEvent, document, handleClientCommand, postNotify)

worker.onmessage = ({data}) => {
  if (data.type === 'http-progress') {
    updateDownloadProgress(data.loaded, data.total)
    return
  }
  if (data.type !== 'patch') return
  clearTransientProgress()
  host.apply(new Uint8Array(data.bytes))
  document.documentElement.style.visibility = 'visible'
  resolveFirstPatch()
}

await firstPatchApplied
