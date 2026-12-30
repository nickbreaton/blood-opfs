# Blood Web v4 with OPFS

Both examples instantiate Wasm with OPFS imports and suspend inside a long-running Blood program. The standard Blood Web loader expects a module without imports. The examples therefore use the v4 DOM runtime with their own event loop.

1. The DOM runtime encodes each event as bytes. The page queues those bytes until Blood calls `Page.next()`.
2. [page.blood](page.blood) passes the bytes to `web.host.dispatch_bare`. During dispatch the app borrows the page state through a `std.hot` slot. The route callback saves the typed message and calls `skip_draw()`.
3. The loop takes back the state, handles the message and performs any filesystem work. SQLite keeps the connection and lock outside the UI state.
4. The loop commits the view and sends the patch to the DOM runtime. If the patch exceeds the initial buffer, `HOST_READ` retrieves it without rendering twice.

Git handles streaming downloads, timers, image URLs and dialog cancellation in its own page code. The shared runtime excludes HMR, motion and network extensions.

## Refreshing the vendored runtime

Normal builds use the checked-in JavaScript. When updating Blood Web, keep the pins in all three example packages aligned. From the repository root, point the generator at a checkout of that revision.

```sh
bun examples/git/vendor/build.mjs /path/to/blood-web
blood pkg lock
blood test
sh examples/git/build.sh
sh examples/sqlite/build.sh
```

The [generator](../git/vendor/build.mjs) adapts upstream `js/blood-core.js`. Review its mount and event handling when updating the pin, then try submitting a query and cloning a repository in a JSPI-capable browser.
