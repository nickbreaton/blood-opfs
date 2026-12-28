const $ = selector => document.querySelector(selector)
const worker = new Worker('worker.js')
const pending = new Map()
const buttons = new Map()
let seq = 0, revision = 0, repos = [], current, selection, imageUrl = ''

function call(action, args = {}) {
  return new Promise((resolve, reject) => {
    pending.set(++seq, {resolve, reject})
    worker.postMessage({action, seq, ...args})
  })
}
function status(message = '') {
  if ($('dialog').open) {
    $('#notice').textContent = message
    return
  }
  $('#status').textContent = message
  $('#status').hidden = !message
}
worker.onmessage = ({data: {seq, value, error, progress}}) => {
  if (progress) return status(progress)
  const job = pending.get(seq)
  pending.delete(seq)
  error ? job.reject(Error(error)) : job.resolve(value)
}
worker.onerror = e => {
  for (const job of pending.values()) job.reject(Error(e.message))
  pending.clear()
}

function browse(show) {
  $('main').classList.toggle('browse', show)
  $('#files').hidden = show
}
function tree(files) {
  buttons.clear()
  const dirs = new Map([['', document.createDocumentFragment()]])
  for (const path of files) {
    const parts = path.split('/')
    const name = parts.pop()
    let prefix = ''
    for (const part of parts) {
      const parent = dirs.get(prefix)
      prefix += part + '/'
      if (dirs.has(prefix)) continue
      const details = document.createElement('details')
      const summary = document.createElement('summary')
      const children = document.createElement('div')
      summary.textContent = part
      details.append(summary, children)
      parent.append(details)
      dirs.set(prefix, children)
    }
    const button = document.createElement('button')
    button.textContent = name
    button.onclick = () => openFile(path).catch(e => status(e.message))
    buttons.set(path, button)
    dirs.get(prefix).append(button)
  }
  for (const dir of dirs.values()) {
    const sorted = [...dir.children].sort((a,b) =>
      Number(b.tagName==='DETAILS') - Number(a.tagName==='DETAILS') ||
      a.firstChild.textContent.localeCompare(b.firstChild.textContent,undefined,{numeric:true}))
    dir.replaceChildren(...sorted)
  }
  $('aside').replaceChildren(dirs.get(''))
}

async function openFile(path) {
  const ticket = ++revision
  const {id} = current
  const file = await call('read', {id, path})
  if (ticket !== revision) return
  if (selection.current !== id || selection.paths[id] !== path) {
    selection.current = id
    selection.paths[id] = path
    await call('save', {selection})
    if (ticket !== revision) return
  }
  mark(path)
  showFile(path,file)
}
function mark(path) {
  const active = buttons.get(path)
  $('aside [aria-current]')?.removeAttribute('aria-current')
  active.setAttribute('aria-current','page')
  for (let node = active.parentElement; node; node = node.parentElement) {
    if (node.tagName === 'DETAILS') node.open = true
  }
  active.scrollIntoView({block:'nearest'})
}
function clearImage() {
  if (imageUrl) { URL.revokeObjectURL(imageUrl); imageUrl = '' }
  const img = $('#preview')
  img.onerror = null
  img.removeAttribute('src')
  $('#image').hidden = true
  $('pre').hidden = false
}
function showFile(path,file) {
  $('#path').textContent = path
  $('#path').scrollLeft = $('#path').scrollWidth
  $('#size').textContent = file.size.toLocaleString() + ' bytes'
  clearImage()
  if (file.image && file.bytes) {
    const url = URL.createObjectURL(new Blob([file.bytes],{type:file.image}))
    const img = $('#preview')
    imageUrl = url
    img.alt = path
    img.onerror = () => {
      if (imageUrl !== url) return
      clearImage()
      $('pre').textContent = 'Could not display image.'
    }
    img.src = url
    $('#image').hidden = false
    $('pre').hidden = true
    $('pre').textContent = ''
  } else {
    $('pre').textContent = file.message ?? file.text
    $('pre').scrollTop = 0
  }
  browse(false)
}

async function select(repo) {
  revision++
  current = repo
  clearImage()
  browse(true)
  status()
  $('#workspace').hidden = !repo
  if (!repo) return
  $('select').replaceChildren(...repos.map(r=>new Option(r.name,r.id)))
  $('select').value = repo.id
  $('#revision').textContent = repo.sha.slice(0,7)+' ▾'
  $('#revision').title = repo.sha
  $('#meta').textContent = repo.files.length + ' files'
  tree(repo.files)
  $('pre').textContent = $('#path').textContent = $('#size').textContent = ''
  $('aside').scrollTop = 0
  if (selection.current !== repo.id) {
    selection.current = repo.id
    await call('save',{selection})
  }
  const saved = selection.paths[repo.id]
  if (matchMedia('(max-width:680px),(max-height:480px)').matches) {
    if (buttons.has(saved)) mark(saved)
    if (!repo.files.length) $('aside').textContent = 'No tracked files'
    return
  }
  const path = buttons.has(saved) ? saved : repo.files.find(p=>/^readme(\.md)?$/i.test(p)) ?? repo.files[0]
  if (path) await openFile(path)
  else $('#path').textContent = 'No tracked files'
}

async function busy(task) {
  const controls = document.querySelectorAll('form button, nav button, select')
  controls.forEach(el=>el.disabled=true)
  $('aside').inert = true
  try { await task() }
  catch (e) { status(e.message) }
  finally {
    controls.forEach(el=>el.disabled=false)
    $('aside').inert = false
    $('#workspace').style.visibility = 'visible'
  }
}
$('form').onsubmit = e => {
  e.preventDefault()
  if ($('form button').disabled) return
  $('input').blur()
  busy(async()=>{
    status('Cloning…')
    const repo = await call('clone',{url:$('input').value})
    repos.unshift(repo)
    $('input').value = ''
    await select(repo)
  })
}
$('select').onchange = e => busy(()=>select(repos.find(r=>r.id===e.target.value)))
$('#files').onclick = ()=>browse(true)
$('#remove').onclick = ()=>busy(async()=>{
  if (!confirm('Remove the local copy of '+current.name+'?')) return
  await call('remove',{id:current.id})
  delete selection.paths[current.id]
  selection.current = null
  await call('save',{selection})
  repos = repos.filter(r=>r!==current)
  await select(repos[0])
})
busy(async()=>{
  selection = await call('load')
  repos = await call('list')
  await select(repos.find(r=>r.id===selection.current) ?? repos[0])
})

const dialog = $('dialog')
let working = false
async function revisions(action, hash) {
  if (working) return
  working = true
  const controls = dialog.querySelectorAll('button,input')
  controls.forEach(el=>el.disabled=true)
  if (action !== 'history') status(action === 'fetch' ? 'Fetching…' : 'Checking out…')
  try {
    const {repo,commits} = await call(action,{id:current.id,hash})
    Object.assign(current,repo)
    if (action==='checkout') {
      dialog.close()
      await busy(()=>select(current))
      return
    }
    $('#historyHead strong').textContent = repo.branch || 'Commits'
    $('#notice').textContent = 'Current '+repo.sha.slice(0,8)+' · '+commits.length+' recent commits. Fetch to update and load more.'
    $('#log').replaceChildren(...commits.map(({oid,title})=>{
      const row=document.createElement('button')
      const code=document.createElement('code')
      const label=document.createElement('span')
      row.title=oid
      row.dataset.oid=oid
      code.textContent=oid.slice(0,8)
      label.textContent=(oid===repo.tip?'Latest · ':'')+title
      row.append(code,label)
      if(oid===repo.sha)row.setAttribute('aria-current','true')
      row.onclick=()=>revisions('checkout',oid)
      return row
    }))
    if (action === 'history') {
      $('#checkout input').value = ''
      $('#log').scrollTop = 0
      dialog.showModal()
    }
  } catch(e) { status(e.message) }
  finally {
    working=false
    controls.forEach(el=>el.disabled=false)
  }
}
$('#revision').onclick=()=>busy(()=>revisions('history'))
$('#close').onclick=()=>dialog.close()
dialog.oncancel=e=>{if(working)e.preventDefault()}
$('#fetch').onclick=()=>revisions('fetch')
$('#checkout').onsubmit=e=>{
  e.preventDefault()
  $('#checkout input').blur()
  revisions('checkout',$('#checkout input').value)
}
