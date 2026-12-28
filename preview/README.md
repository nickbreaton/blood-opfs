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

[clone.blood](app/clone.blood) downloads a repository in steps, so the browser can paint between them and a stopped clone can continue.

1. **History:** [http.blood](app/http.blood) asks for the latest ten commits and their folders, without file contents. Git servers refuse requests from other websites, so these go through this example's own server.
2. **Files:** [pack.blood](app/pack.blood) reads those folders to find which files are missing. The clone then requests them 500 at a time.
3. **Index:** the finished packs are joined into one, and Blood writes the index its Git library needs.

Every download streams straight into OPFS, and the last step reads it back a piece at a time. Neither holds a whole pack in memory. Only a single file has to fit.

A pack gets its final name, such as `repositories/<id>/download/part-3.pack`, only after its checksum matches. If the connection drops or you refresh, the clone continues by itself from the first missing part. A file lock stops a second tab from continuing the same clone. Closing the toast stops the clone and deletes its files.

JavaScript sends each downloaded chunk to Blood as an event, so the page stays usable and several repositories can download at once. Blood asks for the next chunk only after saving the last one. Events carry the clone's number.

Some servers cannot send files separately. Those send everything in the first step, so a stopped download starts again. The server must support shallow Smart HTTP and SHA-1.

Blood Web's own `Cmds.fetch` decodes the whole reply as text, which would corrupt a pack, so the example uses a small `Http` service instead. Indexing is one long step, so it calls `Page.let_page_update()` to let the page paint and scroll. Clicks wait until it finishes.

## What runs in JavaScript?

[app.js](public/app.js) mounts the module with the [OPFS runtime](../src/opfs.blood.js) and connects it to the page. It has two halves:

- **DOM:** Blood Web's DOM host applies patches and reports events. The rest handles browser features such as native dialogs, scrolling and image URL cleanup.
- **Functions Blood calls:** events, streaming downloads and Blob URLs. The preview's extern services import these directly.

The views, messages and patches are standard Blood Web. The event loop is specific to this example. Blood Web's own `mountWasm` calls short exports instead, and only accepts modules without imports.

The native [server](server/main.blood) serves static assets and streams Git requests under `/git/` to the real host. It never opens a repository.
