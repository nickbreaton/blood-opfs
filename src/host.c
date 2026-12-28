#ifdef __wasm__
#define OPFS_IMPORT(name) __attribute__((import_module("env"),import_name(name)))

OPFS_IMPORT("opfs_request") extern long long opfs_host_request(int,int,int,int,int,int,int,long long,long long);
OPFS_IMPORT("opfs_take") extern void opfs_host_take(int,int);
OPFS_IMPORT("opfs_meta") extern long long opfs_host_meta(int);

long long opfs_request(int a,int b,int c,int d,int e,int f,int g,long long h,long long i){
    return opfs_host_request(a,b,c,d,e,f,g,h,i);
}
void opfs_take(int a,int b){opfs_host_take(a,b);}
long long opfs_meta(int a){return opfs_host_meta(a);}

static const char opfs_mount_js[] = {
#embed "js/mount.js"
};
__attribute__((export_name("opfs_js_ptr"))) const char *opfs_js_ptr(void){return opfs_mount_js;}
__attribute__((export_name("opfs_js_len"))) int opfs_js_len(void){return sizeof opfs_mount_js;}
#else
typedef int opfs_unused;
#endif
