// No "use strict" of its own: its generators have theirs.
function* strictGen(a) {
  "use strict";
  yield a;
}
function* strictGenNever(a) {
  "use strict";
  yield a;
}
const strictExpr = function* (a, b) {
  "use strict";
  yield a + b;
};
const named = {
  prop: function* () {
    "use strict";
    yield 1;
  },
};
{
  function* inBlock() {
    "use strict";
    yield this;
  }
  named.inBlock = inBlock;
}
module.exports = { strictGen, strictGenNever, strictExpr, named };
