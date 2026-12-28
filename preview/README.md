# Repository viewer

This preview is the showcase for the `opfs` package and [blood-web](https://github.com/anomalyco/blood-web): a repository browser, Git operations, Smart HTTP transport, selection, and history dialog written in Blood, with the UI state and filesystem in the same `blood-web` app.

Open http://localhost:5192/ or serve `public/` over HTTPS with `application/wasm` and `text/javascript` for `.js`. A JSPI-capable browser is required (Chrome/Edge 137+, Firefox 153+, Safari 27+). Build with `sh build.sh`; it only needs Blood 0.0.25 (and its Clang toolchain). `./serve` is a tiny native Blood static server (`server/main.blood`, built on `pkg/http`).

## Blood Web architecture

Keep the `web` revision in `app/package.blood` and `vendor/blood-dom.min.js` in sync. Copy the runtime from `js/blood-dom.min.js` at the same upstream commit and run `blood pkg update web` when upgrading.

The page uses `createHost` and the worker runs an `IslandHost` in Blood. On startup, `bw_mount` restores OPFS state and queues browser commands before calling `mount`. This keeps the first frame complete and preserves the commands that `mount_with` would clear.

For DOM events, `IslandHost.dispatch` runs the service-free `on` reducer. For a repository operation, the reducer records a `RepoAction`, returns `false` and leaves the command buffer empty. The worker consumes the action under `provide { Store }` and calls `IslandHost.settle` to render the result in the same call. The browser receives one patch. Host replies enter through `bw_notify` and use the same settlement path.

The tree and preview use `View.memo` to retain DOM and event bindings across unrelated updates. Increment `content_revision` when their inputs change.

- `app/ui.blood` defines `AppState`, `Msg`, `draw` (a `web.View<Msg>` tree), `on`, and `notify`. It owns the UI: header, status, repository picker, tree, preview, history dialog, selection, busy states, progress states, and notices.
- `app/model.blood` and `app/storage.blood` hold the in-memory repository/selection model and storage operations. OPFS contains only each repo's bare-style `git` directory; app metadata lives in that repo's Git config and standard refs.
- `app/git.blood` exposes typed operations for metadata, file listing, file reads, history and checkout. Blood's Git library handles tree traversal, revision parsing, ref resolution and history walking.
- `app/pack.blood` handles the missing clone step. Git sends a pack without an index. The native store requires both, so the preview builds the index locally using the library's object types, delta decoder and object IDs.
- `app/http.blood` implements Git Smart HTTP v0 discovery and upload-pack negotiation in Blood, over a three-function JSPI host service (`request`, `length`, `take`). `app/host.c` declares the `view_http_*` -> `env.viewer_http*` bridge symbols.
- `app/ui.blood` declares the one-line filesystem bundle next to the exported providers:

  ```blood
  pub bundle Store = { opfs.Fs }
  ```

  Swap it to `pub bundle Store = { std.sys.MemFs }` to build an in-memory variant. OPFS persists repositories and selection across actions and reloads; `std.sys.MemFs` is scoped to one provider block, so it runs an operation in memory without retaining it afterward.
- `app/ui.blood` exports the Blood Web SPA ABI (`bw_open`, `bw_mount`, `bw_event`, `bw_notify`, `bw_flush`, `bw_close`). `public/worker.js` extracts the embedded `src/js/mount.js` runtime from `app.wasm` using `opfs_js_ptr`/`opfs_js_len`, opens one persistent instance with `openInstance(..., { persist: true, imports })`, supplies the JSPI OPFS and HTTP host imports, and forwards BWOP patch frames to the page.
- `public/app.js` connects Blood Web's `createHost` to the worker. It handles the framework's timers, media queries and ports. Dialogs use `View.hook` to synchronize native modal behavior with Blood state. Escape and image errors return through `HostEvent.Port` as UI messages. Removal confirmation is a Blood view with ordinary buttons.
- `app/browser.blood` uses `Cmds.port` for element scrolling and image previews. The worker creates a Blob from the Git buffer through the Images service. Only its URL travels through the port. The image hook revokes it when the preview changes or unmounts. The worker hosts OPFS and HTTP, and the page displays download progress.

Timer commands wake the worker so `Cloning…` / `Fetching objects…` status renders before a synchronous-looking Blood Smart HTTP request starts. Everything else—including HTTP discovery, pkt-line parsing, pack extraction, pack indexing, Git reads, manifests, and selection—runs in Blood.

`sh build.sh` compiles `viewer.bw_open` to `public/app.wasm` with JSPI (`--opt z`, no `wasm-opt`), builds the native `serve` binary from `server/main.blood`, and copies the pinned `blood-dom.min.js` runtime to `public/blood-dom.js` (all generated files are gitignored). Browser JavaScript lives directly in `public/app.js` and `public/worker.js`. There is no npm/bun package manifest or JavaScript test harness in `preview/`; `blood check` and `blood lint` run from the repository root.

## Behavior

Paste a public HTTPS Git URL. The host must support shallow Smart HTTP and SHA-1. Clone requests ten commits from one branch. To update a snapshot, clone the repository again. Checkout changes the saved commit shown in the tree; it does not write a working copy or merge changes.

OPFS contains only Git repositories: each `<id>/git` is a bare-style Git directory. There are no manifest, selection, or tip sidecar files. Repository display metadata lives inside that repository's `config` (`[remote "origin"]` plus a `[preview]` section for depth, last path, current flag, and cached file/commit lists), checked-out commits live in `HEAD`, and the fetched remote tip lives in standard `refs/remotes/origin/*` plus `refs/remotes/origin/HEAD`. Shallow boundaries live in `git/shallow`. Older pack/index pairs kept under `<id>/repo/.git`, `<id>/manifest.json`, and root `selection.json` are migrated once and removed on first load. Repositories created by the earlier `git.volume` snapshot layout are not migrated; re-clone those repositories. PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG files render as images. Text previews are limited to 2 MiB, image previews to 16 MiB, and downloads to 96 MiB. Use small repositories.
