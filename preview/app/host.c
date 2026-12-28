/*
 * Bridge between Blood's extern `viewer.Http` service (app/http.blood) and the
 * JSPI-wrapped fetch import supplied by worker.js. The C file only resolves the
 * Blood symbol names to stable env imports; all HTTP policy lives in Blood.
 */
#ifdef __wasm__
#define VIEWER_IMPORT(name) __attribute__((import_module("env"), import_name(name)))

VIEWER_IMPORT("viewer_http")
extern long long viewer_http_host(
    int method_ptr, int method_len,
    int url_ptr, int url_len,
    int headers_ptr, int headers_len,
    int body_ptr, int body_len
);
VIEWER_IMPORT("viewer_http_len")
extern long long viewer_http_host_len(void);
VIEWER_IMPORT("viewer_http_take")
extern void viewer_http_host_take(int out_ptr, int out_len);

long long view_http_request(
    int method_ptr, int method_len,
    int url_ptr, int url_len,
    int headers_ptr, int headers_len,
    int body_ptr, int body_len
) {
    return viewer_http_host(
        method_ptr, method_len, url_ptr, url_len,
        headers_ptr, headers_len, body_ptr, body_len
    );
}

long long view_http_length(void) {
    return viewer_http_host_len();
}

void view_http_take(int out_ptr, int out_len) {
    viewer_http_host_take(out_ptr, out_len);
}

// Borrow the image and MIME slices for this call. The worker writes the
// UTF-8 Blob URL into out and returns its byte count, or zero on failure.
VIEWER_IMPORT("viewer_image_url")
extern long long viewer_image_url_host(
    int bytes_ptr, int bytes_len, int mime_ptr, int mime_len, int out_ptr, int out_len
);

long long view_image_url(
    int bytes_ptr, int bytes_len, int mime_ptr, int mime_len, int out_ptr, int out_len
) {
    return viewer_image_url_host(bytes_ptr, bytes_len, mime_ptr, mime_len, out_ptr, out_len);
}
#else
typedef int viewer_http_unused;
#endif
