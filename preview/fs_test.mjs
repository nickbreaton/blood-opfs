import {spawnSync} from 'node:child_process'
import http from 'node:http'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {chromium,webkit,devices} from 'playwright-core'

const dir=dirname(fileURLToPath(import.meta.url))
const tmp=mkdtempSync(join(tmpdir(),'opfs-fs-test-'))
const mobile=process.env.WEBKIT==='1'
const profile=mobile?mkdtempSync(join(tmpdir(),'opfs-webkit-')):null
const run=(cmd,args)=>{
  const result=spawnSync(cmd,args,{cwd:dir,stdio:'inherit'})
  if(result.status!==0)throw Error(`${cmd} failed (${result.status})`)
}
let server,browser,failed=true
try {
  const raw=join(tmp,'raw.wasm'),wasmPath=join(tmp,'fs_test.wasm'),workerPath=join(tmp,'worker.js')
  run('blood',['build','fstest.fs_basic','-o',raw,'--dev','--emit','cdylib','--target','wasm32-unknown-unknown'])
  run(join(dir,'node_modules/.bin/wasm-opt'),[raw,'--enable-simd','--enable-bulk-memory','--enable-sign-ext','--enable-mutable-globals','--enable-nontrapping-float-to-int','--asyncify','--pass-arg=asyncify-imports@env.opfs_request','-o',wasmPath])
  run('bunx',['esbuild','fs_test_worker.js','--bundle','--alias:opfs=..','--outfile='+workerPath])
  const wasm=readFileSync(wasmPath),worker=readFileSync(workerPath)
  server=http.createServer((req,res)=>{
    if(req.url==='/'){res.setHeader('content-type','text/html');res.end('<!doctype html><title>fs test</title>')}
    else if(req.url==='/worker.js'){res.setHeader('content-type','text/javascript');res.end(worker)}
    else {res.statusCode=404;res.end()}
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const url=`http://127.0.0.1:${server.address().port}/`
  browser=mobile?await webkit.launchPersistentContext(profile,devices['iPhone 13']):await chromium.launch({channel:'chrome'})
  const page=await browser.newPage(mobile?{}:{viewport:{width:1000,height:720}})
  page.on('pageerror',e=>console.error('[pageerror]',e.message))
  await page.goto(url)
  const result=await page.evaluate(async ({b64,id})=>{
    const bytes=Uint8Array.from(atob(b64),c=>c.charCodeAt(0))
    const worker=new Worker('/worker.js')
    return await new Promise((resolve,reject)=>{
      worker.onmessage=e=>resolve(e.data)
      worker.onerror=e=>reject(new Error(e.message||'worker error'))
      worker.postMessage({wasm:bytes.buffer,id},[bytes.buffer])
    })
  },{b64:wasm.toString('base64'),id:crypto.randomUUID()})
  console.log(JSON.stringify(result,null,2))
  failed=Boolean(result.error||!result.results||result.results.length!==11||result.results.some(r=>!r.ok))
} catch(e) {
  console.error(e)
} finally {
  if(browser)await browser.close()
  if(server)server.close()
  rmSync(tmp,{recursive:true,force:true})
  if(profile)rmSync(profile,{recursive:true,force:true})
}
process.exitCode=failed?1:0
