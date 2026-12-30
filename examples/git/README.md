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

Both examples use the [shared page adapter](../page/README.md) to run Blood Web v4 with OPFS.

- [app/wasm.blood](app/wasm.blood) is the entry point. It provides `opfs.Fs` once, around the whole program. Everything else only asks for `std.sys.Fs`.
- [app/clone.blood](app/clone.blood) downloads, resumes and indexes repositories (the built-in Git library lacks transport support).
- [app/git.blood](app/git.blood) reads them with the `git` package.
