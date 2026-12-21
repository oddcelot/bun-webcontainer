// hoist.test.ts mocks it with __mocks__/hoist-other.ts; leak.test.ts, which runs later, gets this.
export const name = "real";
