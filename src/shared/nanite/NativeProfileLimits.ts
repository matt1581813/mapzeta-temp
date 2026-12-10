/** Fixed static-triangle catalog bounds. Admission uses these once; page transfers keep the smaller closure ABI. */
export const NATIVE_STREAM_MAXIMUM_PAGES = 64;
/** Concurrent page reads within one Resource Worker preparePages request. */
export const NATIVE_DETAIL_READ_LANES = 12;
/** Full03 actually needs4279 clusters/resource;8192 stays within the existing32MiB logical output bound. */
export const NATIVE_RESOURCE_MAXIMUM_CLUSTERS = 8192;
/** Slot identities fit the existing signed16-bit owner tables; capacity is configured at pool creation. */
export const NATIVE_RESIDENCY_MAXIMUM_SLOTS = 4096;

/** Scene-wide geometry backing ceiling, excluding draw metadata and transient decode buffers. */
export const NATIVE_STREAMING_GEOMETRY_MAX_BYTES = 512 * 1024 * 1024;
