/*! @license MIT keep me */
import "./opts.css";
import { feature } from "bun:bundle";
DEV: console.log("dev only");
if (feature("PREMIUM")) console.log("premium");
function namedFn() { return 1; }
export const el = <div id="x">hi</div>;
export const r = [namedFn, /* @__PURE__ */ Math.max(1, 2)];
