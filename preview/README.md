# Repository viewer

This preview is the showcase for the `opfs` package and [blood-web](https://github.com/anomalyco/blood-web): a repository browser, Git operations, Smart HTTP transport, selection, and history dialog written in Blood, with the UI state and filesystem in the same `blood-web` app.

Open http://localhost:5192/ or serve `public/` over HTTPS with `application/wasm` and `text/javascript` for `.js`. A JSPI-capable browser is required (Chrome/Edge 137+, Firefox 153+, Safari 27+). Build with `sh build.sh`; it only needs Blood 0.0.25 (and its Clang toolchain). `./serve` is a tiny native Blood static server (`server/main.blood`, built on `pkg/http`).

## Blood Web architecture

- `app/ui.blood` defines `AppState`, `Msg`, `draw` (a `web.View<Msg>` tree), `on`, and `notify`. It owns the UI: header, status, repository picker, tree, preview, history dialog, selection, busy states, progress states, and notices.
- `app/model.blood` and `app/storage.blood` hold the in-memory repository/selection model and storage operations. OPFS contains only each repo's bare-style `git` directory; app metadata lives in that repo's Git config and standard refs.
- `app/git.blood` uses the native Blood Git modules (`git.open_bare`, `git.refs`, `git.object.Store`, `git.rev.Walk`, `git.rev_parse`/prefix resolution, and `git.pack` validation/delta helpers). The only local Git-format code is `build_pack_index`: `git` is read-only and upload-pack sends a `.pack` without a `.idx`, so Blood builds the v2 index from the pack using `git.pack`/`git.Oid` before opening it with `git.object.Store`. Shallow boundaries are written to standard `git/shallow` (with a one-time repair for previews created before shallow metadata existed), so native `git.rev.Walk` handles truncated history.
- `app/http.blood` implements Git Smart HTTP v0 discovery and upload-pack negotiation in Blood, over a three-function JSPI host service (`request`, `length`, `take`). `app/host.c` declares the `view_http_*` -> `env.viewer_http*` bridge symbols.
- `app/ui.blood` declares the one-line filesystem bundle next to the exported providers:

  ```blood
  pub bundle Store = { opfs.Fs }
  ```

  Swap it to `pub bundle Store = { std.sys.MemFs }` to build an in-memory variant. OPFS persists repositories and selection across actions and reloads; `std.sys.MemFs` is scoped to one provider block, so it runs an operation in memory without retaining it afterward.
- `app/ui.blood` exports the Blood Web SPA ABI (`bw_open`, `bw_mount`, `bw_event`, `bw_notify`, `bw_flush`, `bw_close`). `public/worker.js` extracts the embedded `src/js/mount.js` runtime from `app.wasm` using `opfs_js_ptr`/`opfs_js_len`, opens one persistent instance with `openInstance(..., { persist: true, imports })`, supplies the JSPI OPFS and HTTP host imports, and forwards BWOP patch frames to the page.
- `public/app.js` and `public/worker.js` are the thin browser-side DOM/worker bridge: `app.js` calls `createHost` from the vendored `blood-dom.js` runtime, forwards delegated DOM events to the worker, and handles the custom host commands for the history modal, confirm dialog, image blob URLs, scrolling, media query, timer, and download-progress display; `worker.js` hosts the OPFS runtime and fetch import. `public/index.html` contains only the stylesheet and module script bootstrap.

Timer commands wake the worker so `Cloning…` / `Fetching…` status renders before a synchronous-looking Blood Smart HTTP request starts. Everything else—including HTTP discovery, pkt-line parsing, pack extraction, pack indexing, Git reads, manifests, and selection—runs in Blood.

`sh build.sh` compiles `viewer.bw_open` to `public/app.wasm` with JSPI (`--opt z`, no `wasm-opt`), builds the native `serve` binary from `server/main.blood`, and copies the pinned `blood-dom.min.js` runtime to `public/blood-dom.js` (all generated files are gitignored). Browser JavaScript lives directly in `public/app.js` and `public/worker.js`. There is no npm/bun package manifest or JavaScript test harness in `preview/`; `blood check` and `blood lint` run from the repository root.

## Behavior

Paste a public HTTPS Git URL. The host must support shallow Smart HTTP and SHA-1. Clone requests ten commits from one branch. Fetch requests fifty more levels of history and updates the remote tip. Checkout changes the saved commit shown in the tree; it does not write a working copy or merge changes.

OPFS contains only Git repositories: each `<id>/git` is a bare-style Git directory. There are no manifest, selection, or tip sidecar files. Repository display metadata lives inside that repository's `config` (`[remote "origin"]` plus a `[preview]` section for depth, last path, current flag, and cached file/commit lists), checked-out commits live in `HEAD`, and the fetched remote tip lives in standard `refs/remotes/origin/*` plus `refs/remotes/origin/HEAD`. Shallow boundaries live in `git/shallow`. Older pack/index pairs kept under `<id>/repo/.git`, `<id>/manifest.json`, and root `selection.json` are migrated once and removed on first load. Repositories created by the earlier `git.volume` snapshot layout are not migrated; re-clone those repositories. PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG files render as images. Text previews are limited to 2 MiB, image previews to 16 MiB, and downloads to 96 MiB. Fetch can retain overlapping packs across tips. Use small repositories.
