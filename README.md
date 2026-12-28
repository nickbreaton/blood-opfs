# opfs

An OPFS-backed `std.sys.Fs` for Blood 0.0.25 WebAssembly applications. Blood implements the filesystem directly over the browser's Origin Private File System: paths, directories, descriptors, metadata, and random access are handled by Blood, while JavaScript in a dedicated worker supplies the browser primitives. There is no in-memory filesystem, volume file, or snapshot step.

## Install from GitHub

Add the following dependency to your package. Replace OWNER, REPO and COMMIT with the repository owner, name and full commit SHA. The package lives at the repository root.

```blood
Dep {
    name: "opfs"
    source: .Git { url: "https://github.com/OWNER/REPO.git", rev: "COMMIT" }
    caps: [.Fs]
    allow_ffi: true
}
```

Run `blood pkg lock`. Grant the caller `.Fs` and link with `--allow-undefined` as in [the preview manifest](preview/app/package.blood). Resolve the worker import by aliasing `opfs` to the package directory from `blood pkg info opfs --json` (`cache_path`).

## Build

`std.sys.Fs` is synchronous, so the module must be instrumented with Binaryen's Asyncify. It pauses the WASM stack while the worker performs asynchronous OPFS directory work, then resumes with the result.

```sh
blood build app.main -o app.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
wasm-opt app.wasm \
  --enable-simd --enable-bulk-memory --enable-sign-ext \
  --enable-mutable-globals --enable-nontrapping-float-to-int \
  --asyncify --pass-arg=asyncify-imports@env.opfs_request \
  -o app.async.wasm
```

Only `env.opfs_request` is asynchronous. `opfs_take` and `opfs_meta` stay synchronous.

## Use

Inside a fallible Blood operation, provide `opfs.Mounted`:

```blood
provide { opfs.Mounted } {
    std.sys.Fs.make_dir_all("notes")?
    std.sys.Fs.write("notes/example",std.bytes.of_str("hello"))?
    let data = std.sys.Fs.read("notes/example")?
    data
}
```

`opfs.Mounted` supplies `opfs.Host` and `opfs.Fs`. Ordinary Blood code and packages that require `std.sys.Fs`, including `git.object.Store`, can use the mounted filesystem. Changes are written directly to OPFS; there is nothing to commit.

### Worker

```js
import { mount, openSession } from 'opfs/src/js/mount.js'

const root = await (await navigator.storage.getDirectory())
  .getDirectoryHandle('notes', { create: true })
const module = await WebAssembly.compileStreaming(fetch('notes.async.wasm'))

const status = await mount(module, root, (api, invoke) =>
  invoke(api.save_notes))
```

- `root` is the OPFS directory mounted at `/`.
- `module` must be the Asyncify-instrumented module.
- Invoke exported functions that touch `std.sys.Fs` through `invoke(fn, ...args)`. `invoke` handles unwind and rewind and returns the export's result.
- Each `mount` call starts a fresh WASM instance. Without a session, handles still open when `run` returns or throws are closed.
- Call `invoke` one at a time. Do not mount two instances on the same root concurrently.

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

## Fs coverage

The package implements the `std.sys.Fs` surface used by Blood applications:

- Whole-file `read`, `read_into`, `read_text`, and `write`
- `list`, `stat`, `stat_fd`, `exists`, `make_dir_all`, `create_dir_mode`, `remove`, `remove_tree`, `rename`, `copy_file_with`, and `resolve`
- `open` with read, write, create, exclusive, truncate, and append modes
- `read_some`, `read_some_max`, `write_all`, `sync`, `size`, `read_at`, `write_at`, `truncate`, and `close`
- `_os`, `_fd`, and read-only `mmap` entry points

OPFS has no hard links, symbolic links, or POSIX locks. `link_os` and `lock` fail with `ENOTSUP`; `read_link` fails with `Invalid`; `symlink` keeps the trait's `ENOSYS` default. Read-only mmap returns a snapshot copied from the file rather than a live shared mapping.

File metadata is limited to what OPFS exposes: inodes are a stable hash of the path, `nlink` is 1, file modification time is the handle timestamp, and directory modification time is zero. Synthetic POSIX mode bits are reported (`0o040755` for directories, `0o100644` for files); requested creation modes are ignored, and `dev` and `changed` are zero. `temp_seed` returns a random nonce.

Once a descriptor is open, descriptor reads, writes, truncation, sync, cached stat, and close are handled synchronously without unwinding Asyncify. On Chrome, reads land directly in WASM memory and writes pass WASM-memory views straight to OPFS. On WebKit, views are copied first because WebKit treats a typed-array view into WASM memory as its whole backing buffer. File copies and non-move renames use 1 MiB chunks. Flush runs before the last descriptor closes or a mount exits.

Renames use `FileSystemHandle.move()` when the target does not exist and the browser exposes it. Rename-over-existing and browsers without `move` fall back to chunked copy plus delete, which is not atomic. Descriptor handles are cached for one `mount` call, or across calls sharing an `openSession()` session, and handles are opened eagerly on `open`. OPFS synchronous access handles require a dedicated worker. The current implementation is not intended for native or Node environments.

## Tests

The preview directory contains browser tests for both the filesystem layer and the Git viewer:

```sh
cd preview
bun install
bun run build
bun run test              # Chrome preview smoke test
WEBKIT=1 bun run test     # mobile WebKit preview smoke test
bun run test:fs           # direct OPFS std.sys.Fs tests in Chrome (session and stateless mounts)
bun run test:fs:webkit    # direct OPFS std.sys.Fs tests in mobile WebKit
```

See [preview](preview/) for the repository viewer that exercises Blood's Git store over this filesystem.
