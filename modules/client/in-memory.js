// `@phenylene/sync-client/in-memory` for resolvers that do not read package.json
// "exports" (TypeScript `moduleResolution: node`, Metro without package
// exports): the same module as the "./in-memory" export.
module.exports = require("./lib/in-memory.js");
