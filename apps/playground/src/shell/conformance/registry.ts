// Bun's test registry serves packages to a native `bun install`; the tests that use it spawn one, so they're skipped.
// It still has to construct, since some files start it while they load.
export class TestRegistry {
  url = "http://127.0.0.1:0/";
  start() {
    return this;
  }
  stop() {}
  [Symbol.dispose]() {}
}
