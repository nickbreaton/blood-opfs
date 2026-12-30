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

2. **Provide OPFS** in the functions you export to JavaScript. It applies to everything called inside the block, including your dependencies.

   ```blood
   provide { opfs.Fs } {
       std.sys.Fs.write("hello.txt", std.bytes.of_str("Hello"))?
       let repo = git.open_bare("my-repo")?
   }
   ```

3. **Connect OPFS**. Serve [opfs.blood.js](src/opfs.blood.js) next to your page. Blood sees the directory you pass as `/`.

   ```js
   import {BloodOpfs} from './opfs.blood.js'

   const opfs = new BloodOpfs(await navigator.storage.getDirectory())
   const instance = await WebAssembly.instantiate(module, {env: opfs.env})
   opfs.attach(instance)
   ```

   `module` is your compiled `WebAssembly.Module`.

## Examples

- [Git repository browser](examples/git/README.md)
- [SQLite console](examples/sqlite/README.md)
