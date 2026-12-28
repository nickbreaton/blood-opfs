# opfs

An OPFS-backed `std.sys.Fs` for Blood 0.0.25 WebAssembly applications. Blood implements the filesystem directly over the browser's Origin Private File System: paths, directories, descriptors, metadata, and random access are handled by Blood, while an embedded JavaScript runtime in a dedicated worker supplies the browser primitives. There is no in-memory filesystem, volume file, or snapshot step.

The transport uses WebAssembly JSPI and runs in a browser with `WebAssembly.Suspending`/`WebAssembly.promising` (Chrome/Edge 137+, Firefox 153+, Safari 27+). There is no Binaryen or `wasm-opt` build step.

## Install from GitHub

Add the following dependency to your package. Replace OWNER, REPO and COMMIT with the repository owner, name and full commit SHA. The package lives at the repository root.

```blood
Dep {
    name: "opfs"
    source: .Git { url: "https://github.com/OWNER/REPO.git", rev: "COMMIT" }
    allow_ffi: true
}
```

Run `blood pkg lock`. If your package declares a `caps` list, include `.Fs`; otherwise omit it. Nothing else needs to be added to the consumer manifest or linker flags.

[`src/host.c`](src/host.c) defines the `opfs_*` symbols, emits the `env.opfs_request`/`opfs_take`/`opfs_meta` imports, embeds [`src/js/mount.js`](src/js/mount.js) in the final WASM module, and exports `opfs_js_ptr()` / `opfs_js_len()`. The C shim uses C23 `#embed`, so building requires a Clang with wasm32 and `#embed` support.

## Build

```sh
blood build app.main -o app.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
```

That is the whole build. `mount` wraps `env.opfs_request` with `WebAssembly.Suspending` and invoked exports with `WebAssembly.promising`.

## Use

Inside a fallible Blood operation, provide `opfs.Fs`:

```blood
provide { opfs.Fs } {
    std.sys.Fs.make_dir_all("notes")?
    std.sys.Fs.write("notes/example",std.bytes.of_str("hello"))?
    let data = std.sys.Fs.read("notes/example")?
    data
}
```

`opfs.Fs` is the public bundle containing the private `Host` bridge and `Opfs` layer. Ordinary Blood code and packages that require `std.sys.Fs`, including `git.object.Store`, can use the mounted filesystem. Changes are written directly to OPFS; there is nothing to commit.

### Worker bootstrap

The JavaScript runtime is embedded in your WASM module. A dedicated worker can extract and import it directly:

```js
const modulePromise = WebAssembly.compileStreaming(fetch('app.wasm'))
const runtimePromise = modulePromise.then(async module => {
  const { exports } = new WebAssembly.Instance(module, {
    env: { opfs_request: () => 0n, opfs_take() {}, opfs_meta: () => 0n },
  })
  const ptr = exports.opfs_js_ptr(), len = exports.opfs_js_len()
  const source = new TextDecoder().decode(
    new Uint8Array(exports.memory.buffer, ptr, len))
  return import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })))
})

const { mount, openSession } = await runtimePromise
const module = await modulePromise
const root = await (await navigator.storage.getDirectory())
  .getDirectoryHandle('notes', { create: true })

const status = await mount(module, root, (api, invoke) =>
  invoke(api.save_notes))
```

- The extraction instance is only used to read the embedded runtime. Provide stubs for any other `env` imports your module uses; the real instance is created by `mount`.
- If your CSP blocks `blob:` module imports, vendor [`src/js/mount.js`](src/js/mount.js) directly and import `{ mount, openSession }` from it instead.
- `root` is the OPFS directory mounted at `/`.
- Invoke exported functions that touch `std.sys.Fs` through `invoke(fn, ...args)`. `invoke` wraps the export with `WebAssembly.promising` and returns a Promise; `mount` awaits your callback.
- Each `mount` call starts a fresh WASM instance. Without a session, handles still open when `run` returns or throws are closed.
- Call `invoke` one at a time. Suspended calls share the WASM linear-memory stack, so do not overlap them. Do not mount two instances on the same root concurrently.

To reuse OPFS handles across calls, create a session and close it when done:

```js
const session = openSession(root)
try {
  await mount(module, session, (api, invoke) => invoke(api.step_one))
  await mount(module, session, (api, invoke) => invoke(api.step_two))
} finally {
  session.close()
}
```

A session keeps idle sync access handles open across mounts (up to 64 by default; pass `{maxOpenFiles}` to change it), flushes and releases every descriptor at the end of each run, and evicts idle handles on removal, rename, or cache pressure. Use one session per root and call `session.close()` before deleting its directory from outside the session.

For a long-lived SPA or worker instance, open one instance instead of mounting per call:

```js
const instance = await openInstance(module, root, { persist: true })
try {
  const handle = await instance.invoke(instance.api.open_app)
  await instance.invoke(instance.api.handle_event, handle)
  instance.endRun() // release descriptor state after each top-level call
} finally {
  instance.close()
}
```

`openInstance` returns `{ api, invoke, endRun, close }`. Pass extra host imports as `{ imports: { envImport: fn } }`; JSPI-suspending imports must be wrapped with `WebAssembly.Suspending`. Keep calls serial, call `endRun()` after each top-level call, and call `close()` only when the worker shuts down. The preview uses this to host its Blood Web app in one dedicated worker.

## Fs coverage

The package implements the `std.sys.Fs` surface used by Blood applications:

- Whole-file `read`, `read_into`, `read_text`, and `write`
- `list`, `stat`, `stat_fd`, `exists`, `make_dir_all`, `create_dir_mode`, `remove`, `remove_tree`, `rename`, `copy_file_with`, and `resolve`
- `open` with read, write, create, exclusive, truncate, and append modes
- `read_some`, `read_some_max`, `write_all`, `sync`, `size`, `read_at`, `write_at`, `truncate`, and `close`
- `_os`, `_fd`, and read-only `mmap` entry points

OPFS has no hard links, symbolic links, or POSIX locks. `link_os` and `lock` fail with `ENOTSUP`; `read_link` fails with `Invalid`; `symlink` keeps the trait's `ENOSYS` default. Read-only mmap returns a snapshot copied from the file rather than a live shared mapping.

File metadata is limited to what OPFS exposes: inodes are a stable hash of the path, `nlink` is 1, file modification time is the handle timestamp, and directory modification time is zero. Synthetic POSIX mode bits are reported (`0o040755` for directories, `0o100644` for files); requested creation modes are ignored, and `dev` and `changed` are zero. `temp_seed` returns a random nonce.

Once a descriptor is open, descriptor reads, writes, truncation, sync, cached stat, and close are handled synchronously without suspending the WASM stack. Reads and writes use typed-array views directly into WASM memory through `FileSystemSyncAccessHandle` on all supported browsers, with no JavaScript-side copy. Whole-file replacement also uses `FileSystemSyncAccessHandle` because WebKit 27's `createWritable()` still ignores typed-array view bounds. File copies and non-move renames use 1 MiB chunks. Flush runs before the last descriptor closes or a mount exits.

Renames use `FileSystemHandle.move()` when the target does not exist and the browser exposes it. Rename-over-existing and browsers without `move` fall back to chunked copy plus delete, which is not atomic. Descriptor handles are cached for one `mount` call, or across calls sharing an `openSession()` session, and handles are opened eagerly on `open`. OPFS synchronous access handles require a dedicated worker. The current implementation is not intended for native or Node environments.

## Checks and preview

From the repository root:

```sh
blood check
blood lint
sh preview/build.sh
cd preview && ./serve
```

`sh preview/build.sh` builds the Blood Web repository viewer into `preview/public/`. See [preview](preview/) for the Blood Web viewer that exercises Blood's Git store and Smart HTTP transport over this filesystem.
