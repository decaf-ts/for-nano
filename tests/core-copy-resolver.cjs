/* eslint-disable @typescript-eslint/no-require-imports, no-undef */
const path = require("path");

const corePackageDir = path.resolve(
  __dirname,
  "..",
  "node_modules",
  "@decaf-ts",
  "core"
);

module.exports = function resolveCoreFromCopiedPackage(request, options) {
  if (request === "@decaf-ts/core" || request.startsWith("@decaf-ts/core/")) {
    return options.defaultResolver(request, {
      ...options,
      basedir: corePackageDir,
    });
  }
  return options.defaultResolver(request, options);
};
