// `@phenylene/devtools/react` for resolvers that do not read package.json
// "exports" (TypeScript `moduleResolution: node`, Metro without package
// exports): the same module as the "./react" export.
module.exports = require("./lib/react.js");
