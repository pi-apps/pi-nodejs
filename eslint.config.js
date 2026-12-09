// ESLint 9 flat config. Same rules as the former .eslintrc.json: eslint:recommended, @typescript-eslint/recommended,
// prettier (turns off the rules that conflict with Prettier), plus the two project rules below.
import js from "@eslint/js";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import prettier from "eslint-config-prettier/flat";
import globals from "globals";

export default [
  { ignores: ["dist/", "node_modules/", "coverage/"] },
  { files: ["**/*.{js,mjs,cjs,ts,mts,cts}"] },
  js.configs.recommended,
  ...tsPlugin.configs["flat/recommended"],
  prettier,
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.node,
    },
    rules: {
      semi: ["error", "always"],
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
];
