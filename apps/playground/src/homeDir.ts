/**
 * The home directory (`os.homedir()`, worker/node/os.ts) as a path in the project: what tools write to `~` (settings,
 * caches, sometimes tokens) lands here. It stays with the project in this browser's storage, but out of shares, zips,
 * folders on disk and Local Bun (persist.ts SKIP), and out of the file tree, the tabs and Go to a file unless the reader
 * shows hidden files (ui/workspace.ts).
 */
export const HOME_DIR = "home/user";

/** Whether `path` (a project path, no leading "/") is the home directory or in it. */
export const inHome = (path: string): boolean => path === HOME_DIR || path.startsWith(`${HOME_DIR}/`);
