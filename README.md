# Blood OPFS

A Blood layer that implements the standard file system service, `std.sys.Fs`, using the browser's Origin Private File System (OPFS) so that files can be written to disk and persisted across page loads.

## Use it

1. **Add the package** in your package's folder, with a full commit SHA from `main`.

   ```sh
   blood pkg add github:nickbreaton/blood-opfs@<sha> --name opfs --allow-ffi
   ```

2. **Provide OPFS** in the functions you export to JavaScript.

   ```blood
   provide { opfs.Fs } {
       std.sys.Fs.write("hello.txt", std.bytes.of_str("Hello"))?
   }
   ```

3. **Connect OPFS**. Serve [opfs.blood.js](src/opfs.blood.js) next to your page. Blood uses the OPFS root as `/` by default. Pass a directory handle to `new BloodOpfs(directory)` to use a subdirectory instead.

   ```js
   import { BloodOpfs } from './opfs.blood.js'

   const opfs = new BloodOpfs()

   const instance = await WebAssembly.instantiate(module, {
     env: opfs.env
   })

   opfs.attach(instance)
   ```

   `module` is your compiled `WebAssembly.Module`.

## Examples

- [Git repository browser](examples/git/README.md)
- [SQLite console](examples/sqlite/README.md)
