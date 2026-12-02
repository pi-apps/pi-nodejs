// pi-backend 1.x needs Node.js 22.12 or later (package.json "engines"): @stellar/stellar-sdk 16 needs Node.js 22, and
// the CommonJS build require()s ES-module-only dependencies, which Node.js 22 supports from 22.12. npm only warns about
// "engines", so this check runs before any dependency loads and fails with a clear message instead of an
// ERR_REQUIRE_ESM or a later runtime error.
const [major, minor] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 12)) {
  throw new Error(
    `pi-backend 1.x requires Node.js 22.12 or later, but this is Node.js ${process.versions.node}. ` +
      "Upgrade Node.js, or stay on pi-backend 0.1.x."
  );
}

export {};
