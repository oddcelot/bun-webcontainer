// @vitest-environment happy-dom
import { expect, test } from "vitest";

test("a Vitest file", () => {
  const span = document.createElement("span");
  span.textContent = "v";
  expect(span).toMatchSnapshot();
});
