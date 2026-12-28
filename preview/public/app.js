import {createHost} from './blood-dom.js'

// Thin DOM/worker bridge. Protocol IDs mirror app/ui.blood and Blood Web host opcodes.
const CLIENT_COMMAND = Object.freeze({
  TIMEOUT: 2, // web.Cmds.timeout
  MATCH_MEDIA: 11, // web.Cmds.match_media
  MODAL_OPEN: 241,
  MODAL_CLOSE: 242,
  CONFIRM: 243,
  IMAGE_SET: 244,
  IMAGE_CLEAR: 245,
  UI_ACTION: 246,
})

const HOST_NOTIFY = Object.freeze({
  TIMEOUT: 2, // HostEvent.Timeout
  MEDIA: 7, // HostEvent.Media
  CONFIRM: 1000,
  IMAGE_ERROR: 1001,
  DIALOG_CANCEL: 1002,
})

const decoder = new TextDecoder()
const initialMobile = matchMedia('(max-width:680px),(max-height:480px)').matches
const worker = new Worker(`worker.js?mobile=${initialMobile ? '1' : '0'}`, {type: 'module'})
const post = (message) => worker.postMessage(message)
const historyDialog = () => document.getElementById('historyDialog')
let previewImageUrl = ''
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

function showHistoryDialog() {
  const dialog = historyDialog()
  if (dialog && !dialog.open) dialog.showModal?.()
}

function closeHistoryDialog() {
  const dialog = historyDialog()
  if (dialog?.open) dialog.close()
}

function setPreviewImage(imageBytes) {
  const image = document.getElementById('preview')
  if (!image) return
  if (previewImageUrl) URL.revokeObjectURL(previewImageUrl)
  const url = URL.createObjectURL(new Blob([imageBytes], {
    type: image.getAttribute('data-mime') || '',
  }))
  previewImageUrl = url
  image.onerror = () => {
    if (previewImageUrl === url) {
      post({type: 'notify', kind: HOST_NOTIFY.IMAGE_ERROR, reqId: 0, payload: ''})
    }
  }
  image.src = url
}

function clearPreviewImage() {
  if (previewImageUrl) {
    URL.revokeObjectURL(previewImageUrl)
    previewImageUrl = ''
  }
  const image = document.getElementById('preview')
  if (image) {
    image.onerror = null
    image.removeAttribute('src')
  }
}

function runUiAction(action) {
  switch (action) {
    case 'reveal': {
      const active = document.querySelector('aside [aria-current]')
      if (!active) return
      for (let node = active.parentElement; node; node = node.parentElement) {
        if (node.tagName === 'DETAILS') node.open = true
      }
      active.scrollIntoView({block: 'nearest'})
      return
    }
    case 'path-end': {
      const path = document.getElementById('path')
      if (path) path.scrollLeft = path.scrollWidth
      return
    }
    case 'pre-top': {
      const pre = document.querySelector('pre')
      if (pre) pre.scrollTop = 0
      return
    }
    case 'aside-top': {
      const aside = document.querySelector('aside')
      if (aside) aside.scrollTop = 0
      return
    }
    case 'log-top': {
      const log = document.getElementById('log')
      if (log) log.scrollTop = 0
      return
    }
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
    case CLIENT_COMMAND.MODAL_OPEN:
      showHistoryDialog()
      break
    case CLIENT_COMMAND.MODAL_CLOSE:
      closeHistoryDialog()
      break
    case CLIENT_COMMAND.CONFIRM: {
      const confirmed = confirm(decoder.decode(payload))
      post({type: 'notify', kind: HOST_NOTIFY.CONFIRM, reqId: 0, payload: confirmed ? '1' : '0'})
      break
    }
    case CLIENT_COMMAND.IMAGE_SET:
      setPreviewImage(payload)
      break
    case CLIENT_COMMAND.IMAGE_CLEAR:
      clearPreviewImage()
      break
    case CLIENT_COMMAND.UI_ACTION:
      runUiAction(decoder.decode(payload))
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
  const dialog = historyDialog()
  const statusHidden = document.getElementById('status')?.hidden
  if (!dialog?.open && statusHidden) return
  const target = document.getElementById(dialog?.open ? 'notice-progress' : 'status-progress')
  if (!target) return
  let message = ` · ${formatByteCount(loaded)}`
  if (total > 0) {
    const percent = Math.min(100, Math.floor((loaded / total) * 100))
    message += ` / ${formatByteCount(total)} (${percent}%)`
  }
  target.textContent = message
}

// Progress lives in child spans outside Blood's virtual text nodes, so clearing these
// before applying a patch keeps the Reconciler's diffs accurate.
function clearTransientProgress() {
  for (const id of ['status-progress', 'notice-progress']) {
    const target = document.getElementById(id)
    if (target) target.textContent = ''
  }
}

const host = createHost(document.body, postEvent, document, handleClientCommand)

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

document.addEventListener('cancel', (event) => {
  if (event.target?.id !== 'historyDialog') return
  event.preventDefault()
  post({type: 'notify', kind: HOST_NOTIFY.DIALOG_CANCEL, reqId: 0, payload: ''})
}, true)

await firstPatchApplied
