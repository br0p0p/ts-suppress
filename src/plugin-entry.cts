// tsserver loads plugins with require() and calls module.exports as the factory,
// so this CommonJS entry re-exports `init` as the module itself. It's built by
// tsconfig.plugin.json into dist/plugin/, which package.json#main points at.
import plugin = require("./plugin.js");
export = plugin.init;
