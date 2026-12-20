/** Named browser target profiles for static compatibility checks. */

/** @typedef {{ id: string, label: string, ecmaVersion: number | null, rules: string[] }} TargetProfile */

const STRICT_JS = [
  "js/optional-chaining",
  "js/nullish-coalescing",
  "js/class-fields",
  "js/bigint",
  "js/resize-observer",
  "js/structured-clone",
  "js/promise-all-settled",
  "js/wasm-post-mvp",
];

const STRICT_CSS = [
  "css/flex-gap",
  "css/aspect-ratio",
  "css/inset",
  "css/is-where",
  "css/backdrop-filter",
];

/** @type {Record<string, TargetProfile>} */
export const PROFILES = {
  "samsung-m63": {
    id: "samsung-m63",
    label: "Samsung Tizen 5.0 (Chromium M63)",
    ecmaVersion: 8,
    rules: ["syntax/ecma-ceiling", ...STRICT_JS, ...STRICT_CSS],
  },
  "lg-chrome68": {
    id: "lg-chrome68",
    label: "LG webOS Chrome 68 class",
    ecmaVersion: 9,
    rules: ["syntax/ecma-ceiling", ...STRICT_JS, ...STRICT_CSS],
  },
  "mac-safari": {
    id: "mac-safari",
    label: "macOS Safari (permissive)",
    ecmaVersion: null,
    rules: [],
  },
  "web-modern": {
    id: "web-modern",
    label: "Modern desktop browser (permissive)",
    ecmaVersion: null,
    rules: [],
  },
};

export const PROFILE_IDS = Object.keys(PROFILES);