// Checks the installed tarball with Node.js and TypeScript. Run after `yarn clean && yarn build`, as a publish does,
// so stale files in dist/ can't hide a broken build (`yarn check:consumers` does all three).
// The type checks use the repo's own TypeScript (see devDependencies) for every setup, plus TypeScript 5.6 for the
// CommonJS node16/nodenext setups, where TS1479 showed up before dist/cjs existed, and TypeScript 5.0 (the oldest the
// README supports) for every setup with skipLibCheck on: @types/node 22 doesn't compile on 5.0 by itself. Both older
// versions are installed into the temp dir.
// Child processes get a minimal environment (no npm auth tokens, a fresh npm cache and empty npmrc files; only the
// registry, proxy and CA settings are passed on), so running this from `npm publish` doesn't hand the publish
// credentials to `npm install`.
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const repo = process.cwd();
const tsc = path.join(repo, "node_modules", "typescript", "bin", "tsc");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-backend-consumers-"));

// HOME points at the temp dir so npm doesn't read the user's ~/.npmrc; npm's user and global config files are empty.
const emptyUserNpmrc = path.join(tmp, "user.npmrc");
const emptyGlobalNpmrc = path.join(tmp, "global.npmrc");
fs.writeFileSync(emptyUserNpmrc, "");
fs.writeFileSync(emptyGlobalNpmrc, "");
const childEnv = {
  PATH: process.env.PATH ?? "",
  HOME: tmp,
  USERPROFILE: tmp, // Windows
  npm_config_cache: path.join(tmp, "npm-cache"),
  npm_config_userconfig: emptyUserNpmrc,
  npm_config_globalconfig: emptyGlobalNpmrc,
  npm_config_update_notifier: "false",
};
// Windows needs the first group to start processes and resolve temp paths. The rest let npm reach the registry from
// behind a proxy or with a custom CA, as the publishing machine does. None of them hold publish credentials (a proxy
// URL can hold proxy credentials, which npm only sends to the proxy).
const passThrough = ["SystemRoot", "SYSTEMROOT", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR"];
passThrough.push("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS");
passThrough.push("npm_config_registry", "npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy", "npm_config_cafile");
for (const name of passThrough) {
  if (process.env[name] !== undefined) childEnv[name] = process.env[name];
}

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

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

// Exact versions, so a later release of either can't block a publish for reasons unrelated to pi-backend.
const oldTsVersion = "5.6.3";
const floorTsVersion = "5.0.4";
const typesNodeVersion = "22.20.7";
const oldTsc = path.join(tmp, "ts-old", "node_modules", "typescript", "bin", "tsc");
const floorTsc = path.join(tmp, "ts-floor", "node_modules", "typescript", "bin", "tsc");

let packed;
try {
  [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", tmp], repo));
  // The runtime loads .env.production from the package root, and `exports` points at these files.
  const required = [
    ".env.production",
    "dist/index.js",
    "dist/index.cjs",
    "dist/index.d.ts",
    "dist/cjs/index.d.ts",
    "dist/cjs/package.json",
  ];
  const packedFiles = new Set(packed.files.map((file) => file.path));
  const missing = required.filter((file) => !packedFiles.has(file));
  if (missing.length) throw new Error(`${packed.filename} lacks ${missing.join(", ")}`);
  fs.writeFileSync(
    path.join(tmp, "package.json"),
    JSON.stringify({ private: true, dependencies: { "pi-backend": `file:./${packed.filename}`, "@types/node": typesNodeVersion } })
  );
  npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], tmp);
  // Separate TypeScripts for the older-version checks, outside the consumer's node_modules.
  for (const [dir, version] of [
    ["ts-old", oldTsVersion],
    ["ts-floor", floorTsVersion],
  ]) {
    fs.mkdirSync(path.join(tmp, dir));
    fs.writeFileSync(path.join(tmp, dir, "package.json"), JSON.stringify({ private: true, dependencies: { typescript: version } }));
    npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], path.join(tmp, dir));
  }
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
  // The pi-apps/demo backend's tsconfig: ES5 output. Declarations must not use syntax ES5 targets reject (`#private`).
  { name: "cjs-node10-es5", type: "commonjs", module: "commonjs", moduleResolution: "node10", target: "es5" },
  { name: "cjs-node16", type: "commonjs", module: "node16", moduleResolution: "node16", oldTs: true },
  { name: "cjs-nodenext", type: "commonjs", module: "nodenext", moduleResolution: "nodenext", oldTs: true },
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

const runs = setups.flatMap((setup) => [
  ...[false, true].map((skipLibCheck) => ({ setup, skipLibCheck, tscPath: tsc, label: "" })),
  ...(setup.oldTs
    ? [false, true].map((skipLibCheck) => ({ setup, skipLibCheck, tscPath: oldTsc, label: "-ts5.6" }))
    : []),
  // module "preserve" (the CommonJS bundler setup) exists from TypeScript 5.4 on.
  ...(setup.module === "preserve" ? [] : [{ setup, skipLibCheck: true, tscPath: floorTsc, label: "-ts5.0" }]),
]);
for (const { setup, skipLibCheck, tscPath, label } of runs) {
  const dir = path.join(tmp, `${setup.name}${label}-skipLibCheck-${skipLibCheck}`);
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
        target: setup.target ?? "es2022",
        strict: true,
        esModuleInterop: true,
        skipLibCheck,
        noEmit: true,
      },
      files: ["index.ts"],
    })
  );
  try {
    run(process.execPath, [tscPath, "-p", dir], dir);
    console.log(`ok    ${path.basename(dir)}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${path.basename(dir)}\n${error.stdout}${error.stderr}`);
  }
}

if (failed) {
  console.log(`\n${failed} check(s) failed. Apps kept in ${tmp}`);
  process.exit(1);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nBoth Node.js entry points load and all ${runs.length} setups type-check against ${packed.filename}.`);
