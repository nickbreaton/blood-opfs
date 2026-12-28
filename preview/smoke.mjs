import {chromium,webkit,devices} from 'playwright-core'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const mobile=process.env.WEBKIT==="1"
const profile=mobile?mkdtempSync(join(tmpdir(),'opfs-webkit-')):null
const browser=mobile?await webkit.launchPersistentContext(profile,devices["iPhone 13"]):await chromium.launch({channel:'chrome'})
try {
  const page=mobile?await browser.newPage():await browser.newPage({viewport:{width:1000,height:720}})
  page.setDefaultTimeout(15000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(()=>{
    for (const name of ['localStorage','sessionStorage']) Object.defineProperty(window,name,{get(){throw Error(name)}})
    window.shifts=[]
    if(PerformanceObserver.supportedEntryTypes.includes('layout-shift')){
      new PerformanceObserver(entries=>{
        for(const entry of entries.getEntries())if(!entry.hadRecentInput)window.shifts.push(entry.value)
      }).observe({type:'layout-shift',buffered:true})
    }
  })
  const click=async name=>{
    const target=page.getByRole('button',{name,exact:true})
    if(mobile)await target.tap()
    else await target.click()
  }
  const url=process.env.PREVIEW_URL||'http://localhost:5192/'
  // WebKit can share OPFS across temporary profiles, so clear this origin first.
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>reset</title>'}))
  await page.goto(url)
  await page.evaluate(async()=>{const root=await navigator.storage.getDirectory();await root.removeEntry('repo-view',{recursive:true}).catch(()=>{})})
  await page.unroute('**/*')
  await page.goto(url)
  await page.getByRole('textbox').fill('https://github.com/anomalyco/blood-web.git')
  await click('Clone')
  await page.locator('aside').waitFor()
  await page.evaluate(()=>{
    const dialog=document.querySelector('dialog')
    const show=dialog.showModal.bind(dialog)
    dialog.showModal=()=>{
      show()
      window.opening={count:dialog.querySelectorAll('#log button').length,
        notice:dialog.querySelector('#notice').textContent,rect:dialog.getBoundingClientRect().toJSON()}
    }
  })
  await click('Commits')
  await page.waitForFunction(()=>window.opening)
  const opening=await page.evaluate(()=>window.opening)
  assert.ok(opening.count>0 && opening.notice.includes('recent commits'))
  await page.waitForTimeout(250)
  assert.deepEqual(await page.locator('dialog').evaluate(el=>el.getBoundingClientRect().toJSON()),opening.rect)
  const rows=page.locator('#log button')
  const tip=await rows.first().getAttribute('data-oid')
  const old=await rows.nth(1).getAttribute('data-oid')
  await page.getByLabel('Commit hash').fill('not-a-hash')
  await click('Check out')
  await page.getByText(/hexadecimal characters/).waitFor()
  assert.equal(await page.locator('#revision').getAttribute('title'),tip)
  await page.getByLabel('Commit hash').fill(old.slice(0,10))
  await click('Check out')
  await page.waitForFunction(hash=>document.querySelector('#revision').title===hash,old)
  await page.reload()
  await click('Commits')
  await click('Fetch')
  await page.locator('#log button').nth(10).waitFor({state:'attached'})
  assert.equal(await page.locator('#revision').getAttribute('title'),old)
  await page.locator('#log button[data-oid="'+tip+'"]').click()
  await page.waitForFunction(hash=>document.querySelector('#revision').title===hash,tip)
  console.log('Hash checkout, reload, fetch and checkout from history passed')
  if(mobile)assert.equal(await page.textContent('pre'),'')
  await page.locator('summary').filter({hasText:/^docs$/}).click()
  await click('research.md')
  await page.waitForFunction(()=>document.querySelector('#path').textContent==='docs/research.md')
  const text=await page.textContent('pre')
  assert.ok(text.length>200)
  await page.context().route('https://**',route=>new URL(route.request().url()).origin===new URL(page.url()).origin?route.continue():route.abort())
  await page.reload()
  if(mobile){
    await page.locator('aside [aria-current]').waitFor()
    assert.equal(await page.textContent('pre'),'')
    await click('research.md')
  }
  await page.waitForFunction(()=>document.querySelector('#path').textContent==='docs/research.md')
  assert.equal(await page.textContent('pre'),text)
  await page.waitForTimeout(300)
  assert.deepEqual(await page.evaluate(()=>window.shifts),[])
  if(mobile)await click('Files')
  for(const name of ['examples','landing','public']){
    await page.locator('summary:visible').filter({hasText:new RegExp('^'+name+'$')}).click()
  }
  const favicon=page.locator('aside button:visible').filter({hasText:/^favicon\.svg$/})
  if(mobile)await favicon.tap()
  else await favicon.click()
  await page.waitForFunction(()=>{
    const img=document.querySelector('#preview')
    return img.complete&&img.naturalWidth>0&&!document.querySelector('#image').hidden
  })
  const image=await page.evaluate(()=>({
    preHidden:document.querySelector('pre').hidden,
    preText:document.querySelector('pre').textContent,
    src:document.querySelector('#preview').src,
    alt:document.querySelector('#preview').alt,
    path:document.querySelector('#path').textContent
  }))
  assert.equal(image.preHidden,true)
  assert.equal(image.preText,'')
  assert.ok(image.src.startsWith('blob:'))
  assert.equal(image.alt,'examples/landing/public/favicon.svg')
  assert.equal(image.path,'examples/landing/public/favicon.svg')
  console.log('Image preview passed')
  await page.setViewportSize({width:390,height:760})
  await click('Files')
  await page.locator('aside').waitFor()
  await click('README.md')
  await page.waitForFunction(()=>document.querySelector('pre').textContent.includes('# blood-web'))
  await page.setViewportSize({width:844,height:390})
  page.on('dialog',d=>d.accept())
  await click('Remove')
  await page.locator('#workspace').waitFor({state:'hidden'})
  assert.deepEqual(errors,[])
  console.log('Clone, tree, OPFS restore, mobile navigation and removal passed')
}finally{await browser.close();if(profile)rmSync(profile,{recursive:true,force:true})}
