/**
 * @jest-environment jsdom
 * @jest-environment-options {"url": "https://example.com/path?q=1", "html": "<!DOCTYPE html><title>Options</title><p id=p>from options</p>"}
 */
import { expect, test } from "bun:test";

test("options", () => {
  expect(location.href).toBe("https://example.com/path?q=1");
  expect(document.title).toBe("Options");
  expect(document.getElementById("p")?.textContent).toBe("from options");
});
