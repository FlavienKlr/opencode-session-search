// Package entry point. Plugin-package discovery loads index.ts from a package
// directory; package.json main/exports point here too. Both resolve to the
// same plugin object.
export { default } from "./plugin/session-search.ts"
