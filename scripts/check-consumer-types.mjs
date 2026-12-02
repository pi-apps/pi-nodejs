// Packs the current build and type-checks a tiny app against it in each common TypeScript setup,
// with skipLibCheck off and on. Run after `yarn clean && yarn build`, as a publish does, so stale files in dist/ can't hide a
// broken build (`yarn check:consumers` does all three).
// Each app also assigns a PiNetwork to a number under @ts-expect-error, so it fails if the types come through as `any`.
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const repo = process.cwd();
const tsc = path.join(repo, "node_modules", "typescript", "bin", "tsc");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-backend-consumers-"));

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// On Windows `npm` is an npm.cmd shim, which execFileSync can't start without a shell,
// so run npm's JS entry point with this Node instead. (Under `yarn`, npm_execpath points at yarn, not npm.)
const findNpmCli = () => {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), // Windows
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), // Unix
  ];
  return candidates.find((file) => file && path.basename(file) === "npm-cli.js" && fs.existsSync(file));
};
const npmCli = findNpmCli();
if (!npmCli && process.platform === "win32") throw new Error("Could not find npm-cli.js next to " + process.execPath);
const npm = (args, cwd) => (npmCli ? run(process.execPath, [npmCli, ...args], cwd) : run("npm", args, cwd));

const [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", tmp], repo));
fs.writeFileSync(
  path.join(tmp, "package.json"),
  JSON.stringify({ private: true, dependencies: { "pi-backend": `file:./${packed.filename}`, "@types/node": "22" } })
);
npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], tmp);

const source = `import PiNetwork, { PiPaymentError, PiSubscriptionError } from "pi-backend";
const pi = new PiNetwork("api-key", "wallet-seed");
// @ts-expect-error a PiNetwork is not a number; this line only compiles if the types are missing
const wrong: number = pi;
export { wrong, PiPaymentError, PiSubscriptionError };
`;

const setups = [
  { name: "cjs-node10", type: "commonjs", module: "commonjs", moduleResolution: "node10" },
  { name: "cjs-node16", type: "commonjs", module: "node16", moduleResolution: "node16" },
  { name: "cjs-nodenext", type: "commonjs", module: "nodenext", moduleResolution: "nodenext" },
  { name: "esm-node16", type: "module", module: "node16", moduleResolution: "node16" },
  { name: "esm-nodenext", type: "module", module: "nodenext", moduleResolution: "nodenext" },
  { name: "esm-bundler", type: "module", module: "esnext", moduleResolution: "bundler" },
];

let failed = 0;
for (const setup of setups) {
  for (const skipLibCheck of [false, true]) {
    const dir = path.join(tmp, `${setup.name}-skipLibCheck-${skipLibCheck}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: setup.type }));
    fs.writeFileSync(path.join(dir, "index.ts"), source);
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: setup.module,
          moduleResolution: setup.moduleResolution,
          target: "es2022",
          strict: true,
          esModuleInterop: true,
          skipLibCheck,
          noEmit: true,
        },
        files: ["index.ts"],
      })
    );
    try {
      run(process.execPath, [tsc, "-p", dir], dir);
      console.log(`ok    ${path.basename(dir)}`);
    } catch (error) {
      failed++;
      console.log(`FAIL  ${path.basename(dir)}\n${error.stdout}${error.stderr}`);
    }
  }
}

if (failed) {
  console.log(`\n${failed} setup(s) failed. Apps kept in ${tmp}`);
  process.exit(1);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nAll ${setups.length * 2} setups type-check against ${packed.filename}.`);
