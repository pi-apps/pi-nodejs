// Marks dist/cjs/ as CommonJS, so TypeScript reads the declarations there as CommonJS for `require("pi-backend")`.
// (The package itself is "type": "module", so dist/*.d.ts are read as ES modules.)
import fs from "fs";

fs.mkdirSync("dist/cjs", { recursive: true });
fs.writeFileSync("dist/cjs/package.json", JSON.stringify({ type: "commonjs" }) + "\n");
