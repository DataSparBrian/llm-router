import { builtinModules } from "node:module";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

const runtimeMessage = "Runtime code runs in Spin (WebAssembly), where Node.js APIs do not exist.";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/.spin/**", "spike/**"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["*.js"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Runtime source for Spin: no Node.js modules (with or without the node: prefix) or globals.
    files: [
      "packages/contracts/src/**/*.ts",
      "packages/spin-support/src/**/*.ts",
      "apps/*/src/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: builtinModules.map((name) => ({ name, message: runtimeMessage })),
          patterns: [{ group: ["node:*"], message: runtimeMessage }],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...[
          "Buffer",
          "process",
          "require",
          "module",
          "global",
          "__dirname",
          "__filename",
          "setImmediate",
        ].map((name) => ({ name, message: runtimeMessage })),
      ],
    },
  },
  { files: ["**/*.js"], ...tseslint.configs.disableTypeChecked },
  {
    // k6 scripts run in k6's JavaScript runtime, which provides __ENV.
    files: ["tests/load/**/*.k6.js"],
    languageOptions: { globals: { __ENV: "readonly" } },
  },
);
