// The worker's own URL, read once: while a test file runs in a DOM environment (node/testEnvironment.ts), the global
// `location` (and `self`) are its window's.
export const WORKER_HREF = self.location.href;
export const WORKER_ORIGIN = self.location.origin;
