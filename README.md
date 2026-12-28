# opfs

This library lets Blood WebAssembly apps use the browser's Origin Private File System through the standard `std.sys.Fs`. Files are private to your site and persist across page loads, and existing Blood code that uses `std.sys.Fs` can run on top of it.

## Getting started

This example counts visits in a file. It has three parts: a Blood function that reads and writes the file, a worker that runs it, and a page that shows the result.

1. **Add the dependency**

   In `package.blood`, add `opfs` and export the function the worker will call. Replace OWNER, REPO and COMMIT with the repository owner, name and full commit SHA.

   ```blood
   Package {
       name: "hello"
       src: "."
       caps: [.Fs]
       deps: [Dep {
           name: "opfs"
           source: .Git { url: "https://github.com/OWNER/REPO.git", rev: "COMMIT" }
           allow_ffi: true
       }]
       ffi: Ffi { symbols: ["count_visit"] }
   }
   ```

   Then run `blood pkg lock`.

2. **Use the file system**

   In `hello.blood`, provide `opfs.Fs` where JavaScript enters your code. Everything inside that block uses `std.sys.Fs` as usual.

   ```blood
   namespace hello

   @export("count_visit")
   pub fn count_visit() -> i32 {
       provide { opfs.Fs } {
           try {
               let visits = std.sys.Fs.read("visits") catch { _ => [] }
               visits.push(1u8)
               let count = visits.len().to_i32()
               std.sys.Fs.write("visits", visits)?
               count
           } catch { _ => -1 }
       }
   }
   ```

3. **Run it in a worker**

   OPFS access needs a dedicated worker. In `public/worker.js`, `mount` connects your WebAssembly module to a directory, which Blood sees as `/`. Call exported functions through `invoke`, one at a time, because file operations can pause while the browser responds.

   ```js
   import { mount } from './opfs.blood.js'

   const module = await WebAssembly.compileStreaming(fetch('app.wasm'))
   const root = await navigator.storage.getDirectory()

   postMessage(await mount(module, root, (api, invoke) => invoke(api.count_visit)))
   ```

   In `public/index.html`, start the worker and show its result:

   ```html
   <!doctype html>
   <p>Visits: <span id="count"></span></p>
   <script type="module">
     const worker = new Worker('worker.js', { type: 'module' })
     worker.onmessage = e => count.textContent = e.data
   </script>
   ```

4. **Build and serve**

   ```sh
   blood build hello.count_visit -o public/app.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
   ```

   Copy [opfs.blood.js](src/opfs.blood.js) into `public/`, using the same commit as your dependency so the two stay compatible. Then serve `public/` from localhost or HTTPS and reload the page to see the count go up.

You'll need a browser with WebAssembly JSPI support.
