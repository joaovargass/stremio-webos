// ESLint flat config. Parser limits are the point: browser scripts must parse on webOS Chrome 68
// (ES2018: no optional chaining, nullish coalescing or other newer syntax), so a syntax error is a failure.
const correctness = {
  "no-dupe-args": "error",
  "no-dupe-keys": "error",
  "no-dupe-else-if": "error",
  "no-duplicate-case": "error",
  "no-func-assign": "error",
  "no-import-assign": "error",
  "no-self-assign": "error",
  "no-unreachable": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-sparse-arrays": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
  "no-cond-assign": ["error", "except-parens"],
  "no-const-assign": "error",
};

export default [
  { ignores: ["node_modules/**", "service/www/**", "service/server.js", "service/bin/**", "service/mlkem.cjs"] },
  {
    // Browser scripts loaded by the TV page: Chrome 68 syntax only.
    files: ["service/webos-*.js", "service/tweak*.js", "app/**/*.js"],
    languageOptions: { ecmaVersion: 2018, sourceType: "script" },
    rules: correctness,
  },
  {
    // Node modules of the service and the computer companion: CommonJS.
    files: ["service/*.js", "mac/*.js", "**/*.cjs"],
    ignores: ["service/webos-*.js", "service/tweak*.js"],
    languageOptions: { ecmaVersion: "latest", sourceType: "commonjs" },
    rules: correctness,
  },
  {
    files: ["**/*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module" },
    rules: correctness,
  },
];
