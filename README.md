# Blood OPFS

A Blood layer that implements the standard file system service, `std.sys.Fs`, using the browser's Origin Private File System (OPFS) so that files can be written to disk and persisted across page loads.

## Use it

1. **Add the package** to `package.blood`, then run `blood pkg lock`.

   ```blood
   deps: [Dep {
       name: "opfs"
       source: .Git { url: "https://github.com/nickbreaton/blood-opfs.git", branch: "main" }
       allow_ffi: true
   }]
   ```

   `allow_ffi` lets the layer call its JavaScript file, which you add in step 3.

2. **Choose OPFS** in the functions you export to JavaScript. It applies to everything called inside the block, including your dependencies.

   ```blood
   provide { opfs.Fs } {
       std.sys.Fs.write("hello.txt", std.bytes.of_str("Hello"))?
       let repo = git.open_bare("my-repo")?
   }
   ```

3. **Start your app** with `mount`, which connects Blood to the browser. The directory you pass is what Blood sees as `/`.

   ```js
   import { mount } from './opfs.blood.js'

   const app = await mount(module, await navigator.storage.getDirectory())
   await app.your_function()
   ```

   `module` is your compiled `WebAssembly.Module`. Copy [opfs.blood.js](src/opfs.blood.js) next to your page, and update it whenever you update the package so the two stay compatible. When calling `mount` from a page, serve this file separately from the same origin so it can start as a worker.

## Examples

- [Git repository browser](examples/git/README.md)
- [SQLite console](examples/sqlite/README.md)
