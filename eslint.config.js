import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**"],
  },
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "error"
    }
  },
  {
    // One wording for every FEATURE_UNAVAILABLE error (W6 retro, 2026-12-10).
    files: ["src/**/*.ts"],
    ignores: ["src/core/feature.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name='OpCliError'][arguments.0.value='FEATURE_UNAVAILABLE']",
          message: "Build FEATURE_UNAVAILABLE errors with featureUnavailable() from src/core/feature.ts.",
        },
      ],
    },
  }
);
