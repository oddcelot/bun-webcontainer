// @vitest-environment jsdom
import { expect, test } from "bun:test";

test("the window is globalThis", () => {
  expect(typeof document).toBe("object");
  expect(window).toBe(globalThis);
  expect(self).toBe(globalThis);
  expect(document.defaultView).toBe(globalThis);
  expect(location.href).toBe("http://localhost:3000/");
  expect(typeof jsdom.serialize).toBe("function");
  expect(navigator.userAgent).toContain("jsdom");
  expect(document.createElement("div")).toBeInstanceOf(HTMLDivElement);
});

test("elements in snapshots", () => {
  const div = document.createElement("div");
  div.id = "main";
  div.className = "a b";
  div.setAttribute("data-x", "1 < 2");
  div.innerHTML = '<span title="t">hi &amp; bye</span><!-- note --><br><input disabled>';
  expect(div).toMatchSnapshot();
  expect(div.firstChild).toMatchSnapshot();
  expect(div.childNodes).toMatchSnapshot();
  expect(div.attributes).toMatchSnapshot();
  expect(div.classList).toMatchSnapshot();
  expect(div.dataset).toMatchSnapshot();
  expect(document.createTextNode("text <node>")).toMatchSnapshot();
  expect(document.createComment("c")).toMatchSnapshot();
  const fragment = document.createDocumentFragment();
  fragment.append(document.createElement("p"), "loose");
  expect(fragment).toMatchSnapshot();
  expect({ node: document.createElement("em"), list: [document.createElement("b")] }).toMatchSnapshot();
  expect(document.createElement("custom-el")).toMatchSnapshot();
});

test("inline", () => {
  const p = document.createElement("p");
  p.textContent = "x";
  expect(p).toMatchInlineSnapshot(`
    <p>
      x
    </p>
  `);
});

test("equal nodes", () => {
  const a = document.createElement("p");
  a.textContent = "same";
  const b = document.createElement("p");
  b.textContent = "same";
  expect(a).toEqual(b);
  expect(a).toStrictEqual(b);
  expect({ n: a }).toMatchObject({ n: b });
  expect([a]).toContainEqual(b);
  expect(a).not.toEqual(document.createElement("p"));
  expect(a).not.toEqual({ textContent: "same" });
});

test("unequal nodes", () => {
  const a = document.createElement("p");
  a.textContent = "x";
  const b = document.createElement("p");
  b.textContent = "y";
  expect(a).toEqual(b);
});

test("the same markup", () => {
  expect(document.createElement("i")).toBe(document.createElement("i"));
});

test("events and storage", () => {
  const button = document.createElement("button");
  let clicks = 0;
  button.addEventListener("click", () => clicks++);
  button.click();
  expect(clicks).toBe(1);
  localStorage.setItem("k", "v");
  expect(localStorage.getItem("k")).toBe("v");
  document.body.innerHTML = "<ul><li>1</li><li>2</li></ul>";
  expect(document.querySelectorAll("li").length).toBe(2);
});

test("an error in a listener fails the test", () => {
  const button = document.createElement("button");
  button.addEventListener("click", () => {
    throw new Error("from a listener");
  });
  button.click();
});
