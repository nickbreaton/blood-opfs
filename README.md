# opfs

This library lets Blood WebAssembly apps use the browser's Origin Private File System through the standard `std.sys.Fs`. Files are private to your site and persist across page loads, and existing Blood code that uses `std.sys.Fs` can run on top of it.

## Getting started

This example counts visits in a file. It has two parts: a Blood function that reads and writes the file, and a page that runs it and shows the result.

1. **Add the dependency**

   In `package.blood`, add `opfs` and export the function the page will call. Replace OWNER, REPO and COMMIT with the repository owner, name and full commit SHA.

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

3. **Run it on the page**

   In `public/index.html`, `mount` connects your WebAssembly module to a directory, which Blood sees as `/`. It returns your exported functions. Each one returns a promise, because Blood pauses while the browser reads and writes files. Wait for one call to finish before starting the next.

   ```html
   <!doctype html>
   <p>Visits: <span id="count"></span></p>
   <script type="module">
     import { mount } from './opfs.blood.js'

     const module = await WebAssembly.compileStreaming(fetch('app.wasm'))
     const root = await navigator.storage.getDirectory()

     const app = await mount(module, root)
     count.textContent = await app.count_visit()
   </script>
   ```

4. **Build and serve**

   ```sh
   blood build hello.count_visit -o public/app.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
   ```

   Copy [opfs.blood.js](src/opfs.blood.js) into `public/`, using the same commit as your dependency so the two stay compatible. Then serve `public/` from localhost or HTTPS and reload the page to see the count go up.

You'll need a browser with WebAssembly JSPI support.
