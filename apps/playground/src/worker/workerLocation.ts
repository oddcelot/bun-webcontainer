// The worker's own URL, read once: while a test file runs in a DOM environment (node/testEnvironment.ts), the global
// `location` (and `self`) are its window's.
// Outside a worker (the unit tests run some of these modules under Bun) there is no location: empty, and loading the
// module doesn't throw.
const loc = (globalThis as { location?: Location }).location;
export const WORKER_HREF = loc?.href ?? "";
export const WORKER_ORIGIN = loc?.origin ?? "";
