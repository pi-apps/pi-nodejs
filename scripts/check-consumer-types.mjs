// Checks the installed tarball with Node.js and TypeScript. Run after `yarn clean && yarn build`, as a publish does,
// so stale files in dist/ can't hide a broken build (`yarn check:consumers` does all three).
// The type checks use the repo's own TypeScript (see devDependencies); other TypeScript versions aren't covered here.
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

let packed;
try {
  [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", tmp], repo));
  fs.writeFileSync(
    path.join(tmp, "package.json"),
    JSON.stringify({ private: true, dependencies: { "pi-backend": `file:./${packed.filename}`, "@types/node": "22" } })
  );
  npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], tmp);
} catch (error) {
  console.error(`Packing or installing failed. Files kept in ${tmp}`);
  throw error;
}

const importBindings = 'import PiNetwork, { PiPaymentError, PiSubscriptionError, SmartContract } from "pi-backend";';
const requireBindings = 'const { default: PiNetwork, PiPaymentError, PiSubscriptionError, SmartContract }';
const typeChecks = `
const pi = new PiNetwork("api-key", "wallet-seed");
// @ts-expect-error this directive becomes unused if the declaration loses its type
const invalidPi: number = pi;
new PiPaymentError("ongoing_payment_found");
new PiSubscriptionError("transaction_not_confirmed");
// @ts-expect-error payment errors only accept payment error codes
new PiPaymentError("transaction_not_confirmed");
// @ts-expect-error subscription errors only accept subscription error codes
new PiSubscriptionError("ongoing_payment_found");
async function checkPayments() {
  const payment = await pi.getPayment("payment-id");
  const amount: number = payment.amount;
  // @ts-expect-error the payment's amount is a number
  const invalidAmount: string = payment.amount;
  await SmartContract.Subscription.process("wallet-seed", 1, 0, 1, { mode: "simulate" });
  // @ts-expect-error the mode is restricted by the subscription declarations
  await SmartContract.Subscription.process("wallet-seed", 1, 0, 1, { mode: "invalid" });
}
`;

const setups = [
  { name: "cjs-node10", type: "commonjs", module: "commonjs", moduleResolution: "node10" },
  { name: "cjs-node16", type: "commonjs", module: "node16", moduleResolution: "node16" },
  { name: "cjs-nodenext", type: "commonjs", module: "nodenext", moduleResolution: "nodenext" },
  { name: "cjs-bundler", type: "commonjs", module: "preserve", moduleResolution: "bundler", useRequire: true },
  { name: "esm-node16", type: "module", module: "node16", moduleResolution: "node16" },
  { name: "esm-nodenext", type: "module", module: "nodenext", moduleResolution: "nodenext" },
  { name: "esm-bundler", type: "module", module: "esnext", moduleResolution: "bundler" },
];

let failed = 0;
// Compare loaded modules because import.meta.resolve requires a flag on early Node 20 releases.
for (const [type, bindings, load, bundle] of [
  ["commonjs", `${requireBindings} = require("pi-backend");`, "require", "index.cjs"],
  ["module", importBindings, "await import", "index.js"],
]) {
  const source = `${bindings}
const actual = ${load}("pi-backend");
const expected = ${load}("./node_modules/pi-backend/dist/${bundle}");
if (actual !== expected) throw new Error("Expected ${bundle} as the entry point");
for (const exported of [PiNetwork, PiPaymentError, PiSubscriptionError, SmartContract.Subscription.process]) {
  if (typeof exported !== "function") throw new Error("Expected a function export");
}
`;
  try {
    run(process.execPath, [`--input-type=${type}`, "-e", source], tmp);
    console.log(`ok    runtime-${type}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  runtime-${type}\n${error.stdout}${error.stderr}`);
  }
}

for (const setup of setups) {
  for (const skipLibCheck of [false, true]) {
    const dir = path.join(tmp, `${setup.name}-skipLibCheck-${skipLibCheck}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: setup.type }));
    const bindings = setup.useRequire
      ? `import PiBackend = require("pi-backend");\n${requireBindings} = PiBackend;`
      : importBindings;
    fs.writeFileSync(path.join(dir, "index.ts"), `${bindings}\n${typeChecks}`);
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
  console.log(`\n${failed} check(s) failed. Apps kept in ${tmp}`);
  process.exit(1);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nBoth Node.js entry points load and all ${setups.length * 2} setups type-check against ${packed.filename}.`);
