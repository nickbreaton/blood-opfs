/*
 * Raw C ABI bridge for the OPFS filesystem layer (src/fs.blood).
 *
 * Blood slices are passed across the WASM boundary as (pointer, byte length)
 * pairs. These wrappers exist only so the Blood extern service symbols
 * (`opfs_request`, `opfs_take`, `opfs_meta`) resolve without --allow-undefined;
 * the C code forwards every argument unchanged to the JavaScript runtime
 * embedded below, which implements the actual OPFS operations.
 */
#ifdef __wasm__
#define OPFS_IMPORT(name) __attribute__((import_module("env"), import_name(name)))

/*
 * Arguments for `opfs_request` / `env.opfs_host_request`:
 *   op_ptr, op_len         UTF-8 operation name bytes: "read", "write", "stat",
 *                          "open", "list", "mkdir", "mkdirs", "remove", "tree",
 *                          "rename", "copy", "resolve", "sync", "next", "at",
 *                          "patch", "truncate", or "close".
 *   path_ptr, path_len     UTF-8 path bytes for path-based operations; empty
 *                          when the operation uses a descriptor (fd != 0).
 *   data_ptr, data_len     Input bytes for write/patch/put or the rename/copy
 *                          destination path. The matching `opfs_take` call
 *                          fills a Blood output slice after the request returns.
 *   fd                     Open descriptor id, or 0 for path-based operations.
 *   at                     Operation-specific unsigned value: open flags for
 *                          "open", byte offset for "at"/"patch", exclusive flag
 *                          for "copy", new length for "truncate", otherwise 0.
 *   len                    Requested byte count for "at"/"next"; otherwise 0.
 *
 * Returns a non-negative operation result/byte count on success, or a negative
 * error status (mapped to std.sys.IoKind by fs.blood).
 */
OPFS_IMPORT("opfs_request")
extern long long opfs_host_request(
    int op_ptr, int op_len,
    int path_ptr, int path_len,
    int data_ptr, int data_len,
    int fd, long long at, long long len
);

/*
 * Copies `length` bytes of the pending request result into `out_ptr..out_ptr+length`
 * in WASM memory. Called by fs.blood after `opfs_request` reports a byte count.
 */
OPFS_IMPORT("opfs_take")
extern void opfs_host_take(int out_ptr, int out_len);

/*
 * Returns metadata from the most recent request:
 *   0  file kind (1 = directory, 0 = file)
 *   1  modification timestamp in nanoseconds
 *   2  stable inode id derived from the path
 *   3  random 32-bit nonce used to seed temporary names
 */
OPFS_IMPORT("opfs_meta")
extern long long opfs_host_meta(int field);

long long opfs_request(
    int op_ptr, int op_len,
    int path_ptr, int path_len,
    int data_ptr, int data_len,
    int fd, long long at, long long len
) {
    return opfs_host_request(op_ptr, op_len, path_ptr, path_len, data_ptr, data_len, fd, at, len);
}

void opfs_take(int out_ptr, int out_len) {
    opfs_host_take(out_ptr, out_len);
}

long long opfs_meta(int field) {
    return opfs_host_meta(field);
}

/* The JavaScript OPFS runtime, embedded into the WASM data section. */
static const char opfs_mount_js[] = {
#embed "js/mount.js"
};

/* Pointer to the embedded JavaScript source, read by the worker bootstrap. */
__attribute__((export_name("opfs_js_ptr"))) const char *opfs_js_ptr(void) {
    return opfs_mount_js;
}

/* Byte length of the embedded JavaScript source. */
__attribute__((export_name("opfs_js_len"))) int opfs_js_len(void) {
    return sizeof opfs_mount_js;
}
#else
typedef int opfs_unused;
#endif
