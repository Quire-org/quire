import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// For React's hooks only: TypeScript (tsc) checks the rest, unused names included. A disable comment
// the rule no longer needs is an error, so the ones that stay each still hold something back.
export default [
  { ignores: ["dist/", "src-tauri/", "engine/", "demo/", "e2e/", "node_modules/"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
];
