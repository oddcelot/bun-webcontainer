// Tests that spawn a Bun need a real one: they're skipped (test.ts counts them).
export const bunEnv = {};
export const bunExe = () => {
  throw new SkipError("needs a native Bun");
};
export class SkipError extends Error {}
// Read by tests that size their input to the build; this is neither.
export const isASAN = false;
export const isDebug = false;
