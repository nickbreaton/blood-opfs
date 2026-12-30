# SQLite console

Run SQL in the browser against a database of about a million rows. The database is stored in OPFS, so your changes are still there after a refresh. It is built with [Blood Web](https://github.com/anomalyco/blood-web) and Blood's `bsqlite` package.

## Run it

From this directory:

```sh
sh build.sh
python3 -m http.server 5194 --bind 127.0.0.1 --directory public
```

Open http://127.0.0.1:5194/ in a browser that supports WebAssembly JSPI. The first visit creates the sample data. **Seed again** replaces the database with a new copy of it.

## Where to look

Both examples use the [shared page adapter](../page/README.md) to run Blood Web v4 with OPFS.

- [wasm.blood](wasm.blood) is the entry point. It provides `opfs.Fs` once, around the whole program, and keeps one database connection open.
- [database.blood](database.blood) runs SQL with `bsqlite` and reads up to 500 rows of the result.
- [seed.blood](seed.blood) builds the sample data in memory, then saves it to OPFS in one write.

Only one tab can open the database at a time.

With Playwright installed and the console running, run `node large-patch.test.mjs http://127.0.0.1:5194/` to check large results and subsequent updates.
