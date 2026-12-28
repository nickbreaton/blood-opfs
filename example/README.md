# Git repository browser

Clone a public Git repository in the browser and browse its files and commits. Repositories are stored in OPFS, so they are still there after a refresh. It is built with [Blood Web](https://github.com/anomalyco/blood-web) and Blood's `git` package.

## Run it

From this directory:

```sh
sh build.sh
./serve
```

Open http://localhost:5192/ in a browser that supports WebAssembly JSPI.

## Where to look

- [app/wasm.blood](app/wasm.blood) is the entry point. It provides `opfs.Fs` once, around the whole program. Everything else only asks for `std.sys.Fs`.
- [app/clone.blood](app/clone.blood) downloads, resumes and indexes repositories.
- [app/git.blood](app/git.blood) reads them with the `git` package.
- [public/app.js](public/app.js) connects Blood to the page.
- [server/main.blood](server/main.blood) serves the page and forwards Git downloads.

## Why it works this way

- **Its own event loop:** Blood Web's `mountWasm` does not accept modules with imports, and OPFS needs them.
- **Downloads through the server:** Git hosts refuse requests from other websites.
- **Files in batches:** each finished batch is saved to OPFS, so an interrupted clone continues from there.
