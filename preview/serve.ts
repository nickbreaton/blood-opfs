const server=Bun.serve({hostname:'127.0.0.1',port:5192,fetch(req){
 const path=new URL(req.url).pathname
 if(!['/','/worker.js','/read.wasm','/app.js'].includes(path))return new Response('Missing',{status:404})
 return new Response(Bun.file('public'+(path==='/'?'/index.html':path)))
}})
console.log(server.url)
