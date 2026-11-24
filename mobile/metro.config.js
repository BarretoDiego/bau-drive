const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
config.watchFolders.push(path.resolve(__dirname, "../shared"));
config.resolver.nodeModulesPaths.push(path.resolve(__dirname, "node_modules"));
if (!config.resolver.sourceExts.includes("mjs")) config.resolver.sourceExts.push("mjs");

module.exports = config;
