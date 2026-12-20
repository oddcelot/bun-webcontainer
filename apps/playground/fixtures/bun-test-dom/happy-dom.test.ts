/**
 * @jest-environment happy-dom
 */
import { expect, test } from "bun:test";

test("the window is globalThis", () => {
  expect(typeof document).toBe("object");
  expect(window).toBe(globalThis);
  expect(typeof happyDOM).toBe("object");
  expect(location.href).toBe("http://localhost:3000/");
  expect(typeof HTMLElement).toBe("function");
});

test("elements in snapshots", () => {
  const div = document.createElement("div");
  div.innerHTML = '<a href="/x" class="link">go</a><p></p>';
  expect(div).toMatchSnapshot();
  expect([div.firstChild, { text: document.createTextNode("t") }]).toMatchSnapshot();
});

test("equal and unequal", () => {
  const a = document.createElement("p");
  a.textContent = "x";
  const b = document.createElement("p");
  b.textContent = "x";
  expect(a).toEqual(b);
  b.setAttribute("id", "other");
  expect(a).toEqual(b);
});

test("state for the next file", () => {
  document.body.innerHTML = "<main>left by happy-dom.test.ts</main>";
});
