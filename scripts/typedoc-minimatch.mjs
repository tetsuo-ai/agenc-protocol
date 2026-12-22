// Loaded before TypeDoc by the docs:api scripts (node --import).
//
// TypeDoc 0.28 asks Minimatch#matchOne which folders to walk. minimatch 11 gives
// that answer only through match(path, partial), so the old name is added here.
// Delete this file when TypeDoc itself asks for minimatch 11.
import { Minimatch } from "minimatch";

Minimatch.prototype.matchOne = function matchOne(parts, _row, partial) {
  // match() looks at every row and turns its answer around for a negated
  // pattern. TypeDoc looks for one row that fits and never wants it turned.
  return this.match(parts.join("/"), partial) !== this.negate;
};
