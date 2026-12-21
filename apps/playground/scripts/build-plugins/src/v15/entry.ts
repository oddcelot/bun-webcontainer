import { v, rel } from "virt";
import raw from "./rel.ts?raw";
import e from "virtual-empty";
import bin from "virtual-bin";
import cls from "virtual-css";
import j from "virtual-json" with { type: "json" };
console.log(v, rel, raw, e, bin, cls, j);
