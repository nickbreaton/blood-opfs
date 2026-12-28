# Browse a Git repository in OPFS

This example clones a public repository in the browser and opens it with Blood's Git library. Refresh the page and your repositories are still there, loaded from browser storage.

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

The loop calls `Page.next()` to wait for an event. That pauses Blood, not the browser, until the page sends one. File access works the same way: Blood makes an ordinary call and pauses until the browser answers.

## Follow a file click

1. [view.blood](app/view.blood) binds each file button to `Msg.OpenFile(index)`.
2. [ui.blood](app/ui.blood) looks up the path and requests `RepoAction.Read(path)`. Blood Web's event callback has no filesystem access, so the event loop runs the action next, before sending a patch to the page.
3. [file.blood](app/file.blood) calls `read_file` in [git.blood](app/git.blood). It opens the bare repository, resolves HEAD and reads the blob at that path.
4. Blood prepares the preview and the view redraws. `View.memo` lets unrelated changes, such as typing in the URL input, skip the tree and preview.

[repositories.blood](app/repositories.blood) handles switching repositories, history, checkout and removal. [storage.blood](app/storage.blood) restores repositories from `repositories/<id>/git` in OPFS. Each repository's config holds the origin URL, whether it was selected and a cached commit list. Checkout changes the detached HEAD without creating a working copy.

## Follow a folder click

Only the top level is read when a repository opens. The first click on a folder requests `RepoAction.List(index)`, and `read_directory` in [git.blood](app/git.blood) reads that one Git tree. The browser opens and closes folders by itself after that.

## Follow a clone

[clone.blood](app/clone.blood) schedules two steps so the browser can paint between them.

- **Download** uses [http.blood](app/http.blood) to request ten levels of history from the default branch through the public CORS proxy. The server must support shallow Smart HTTP and SHA-1. Blood counts received bytes and stops downloads above 96 MiB. Blood Web's own `Cmds.fetch` decodes the whole reply as text, which would corrupt a binary pack, so the example streams bytes through a small `Http` service instead.
- **Index** uses [pack.blood](app/pack.blood) to build the index required by the native Git reader. This is seconds of computation, so it calls `Page.let_page_update()` as it goes to let the page paint and scroll. Blood saves the pack, index, refs and shallow boundaries, then opens the repository.

## What runs in JavaScript?

[app.js](public/app.js) mounts the module with the [OPFS runtime](../src/opfs.blood.js) and connects it to the page. It has two halves:

- **DOM:** Blood Web's DOM host applies patches and reports events. The rest handles browser features such as native dialogs, scrolling and image URL cleanup.
- **Functions Blood calls:** events, streaming downloads and Blob URLs. The preview's extern services import these directly.

The views, messages and patches are standard Blood Web. The event loop is specific to this example. Blood Web's own `mountWasm` calls short exports instead, and only accepts modules without imports.

The native [server](server/main.blood) serves static assets. It never opens a repository.
