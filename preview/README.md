# Browse a Git repository in OPFS

This example clones a public repository in a worker and opens it with Blood's Git library. Refresh the page to reopen the same files from browser storage.

Run these commands from this directory.

```sh
sh build.sh
./serve
```

Open http://localhost:5192/ in a browser with WebAssembly JSPI support and click **Clone Blood**. The build uses Blood and its Clang toolchain.

## Start with the filesystem

[wasm.blood](app/wasm.blood) chooses the filesystem in one place, around the whole program.

```blood
provide { opfs.Fs, Images, Http, Page } {
    // Draw the page, then handle events until it closes.
}
```

Everything else asks only for `std.sys.Fs`. Swap `opfs.Fs` for `std.sys.MemFs` and the app works the same way, except that a refresh forgets your repositories.

The loop calls `Page.next()` to wait for an event. That pauses Blood, not the browser, until the page sends one.

## Follow a file click

1. [view.blood](app/view.blood) binds each file button to `Msg.OpenFile(index)`.
2. [ui.blood](app/ui.blood) looks up the path and requests `RepoAction.Read(path)`. Blood Web's event callback has no filesystem access, so the event loop runs the action next, before sending a patch to the page.
3. [file.blood](app/file.blood) calls `read_file` in [git.blood](app/git.blood). It opens the bare repository, resolves HEAD and reads the blob at that path.
4. Blood prepares the preview and remembers the path on the repository. The view redraws. `View.memo` lets unrelated changes, such as typing in the URL input, skip the tree and preview.

[repositories.blood](app/repositories.blood) handles switching repositories, history, checkout and removal. [storage.blood](app/storage.blood) restores repositories from `repositories/<id>/git` in OPFS. Each repository's config holds the origin URL, selection and cached file and commit lists. Checkout changes the detached HEAD without creating a working copy.

## Follow a clone

[clone.blood](app/clone.blood) schedules two steps so the browser can paint between them.

- **Download** uses [http.blood](app/http.blood) to request ten levels of history from the default branch through the public CORS proxy. The server must support shallow Smart HTTP and SHA-1. Blood counts received bytes and stops downloads above 96 MiB. Blood Web's own `Cmds.fetch` decodes the whole reply as text, which would corrupt a binary pack, so the example streams bytes through a small `Http` service instead.
- **Index** uses [pack.blood](app/pack.blood) to build the index required by the native Git reader. Blood saves the pack, index, refs and shallow boundaries, then opens the repository.

## What runs in JavaScript?

[worker.js](public/worker.js) imports the [OPFS runtime](../src/opfs.blood.js), exposes browser streams and Blob URLs to Blood, and passes events and patches across the worker boundary. The preview's extern services import those functions directly. [app.js](public/app.js) connects Blood Web's DOM host to the worker and handles browser features such as native dialogs, scrolling and image URL cleanup. Only a short URL crosses the image port.

The native [server](server/main.blood) serves static assets. It never opens a repository.
