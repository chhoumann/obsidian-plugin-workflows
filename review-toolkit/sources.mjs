// File scope and ESLint profile of the Obsidian community directory review, from
// obsidianmd/obsidian-workflows v1.2.3 (8167caed39664214d82c86fdfa32e06d8d55f61d,
// src/lint.ts; MIT License, Copyright GitHub). The directory reviews the whole
// repository, not just the plugin's sources: a website/ folder counts.

/** Paths the directory leaves out, relative to the plugin root. */
export const IGNORES = [
	"node_modules",
	"dist",
	"build",
	"pkg",
	"test-vault",
	".obsidian",
	"**/.obsidian/**",
	"esbuild.config.mjs",
	"version-bump.mjs",
	"**/*.test.*",
	"**/*.tests.*",
	"**/*.spec.*",
	"**/*.specs.*",
	"**/test/**",
	"**/tests/**",
	"**/__tests__/**",
	"**/mocks/**",
	"**/__mocks__/**",
	"**/*.cjs",
	"**/*.mjs",
	"**/*.cts",
	"**/*.mts",
	"**/vite*",
	"**/scripts/**",
	"**/docs/**",
	"**/i18n/**",
	"**/i18next/**",
	"**/locale/**",
	"**/locales/**",
	"**/translations/**",
	"**/l10n/**",
	".pnpm-store",
	"**/*.spec.ts",
	"**/testUtils**",
	"automation/**",
	"e2e-tests/**",
];

/** Turns a recommended rule set advisory, except for the eslint-disable comment rules. */
function advisory(config) {
	if (!config.rules) return config;
	const rules = Object.entries(config.rules).map(([rule, setting]) => {
		const [severity, ...options] = [setting].flat();
		const blocks = severity === "error" || severity === 2;
		return [rule, blocks && !rule.startsWith("eslint-comments/") ? ["warn", ...options] : setting];
	});
	return { ...config, rules: Object.fromEntries(rules) };
}

/**
 * The plugin's recommended rules as warnings, with the directory's blocking
 * rules on top.
 * @param {string} root
 * @param {string | undefined} minAppVersion
 */
export function eslintConfig(obsidianmd, root, minAppVersion) {
	return [
		{ ignores: [...IGNORES, "main.js", "manifest.json"] },
		{
			languageOptions: {
				parserOptions: {
					projectService: { allowDefaultProject: ["eslint.config.js"] },
					tsconfigRootDir: root,
					extraFileExtensions: [".json"],
				},
			},
		},
		...obsidianmd.configs.recommended.map(advisory),
		{ linterOptions: { reportUnusedDisableDirectives: "off", reportUnusedInlineConfigs: "off" } },
		{
			files: ["**/*.{ts,tsx,js,jsx}"],
			rules: {
				"no-eval": "error",
				"no-implied-eval": "error",
				"no-unsanitized/method": "error",
				"no-unsanitized/property": "error",
				"obsidianmd/detach-leaves": "error",
				"obsidianmd/no-forbidden-elements": "error",
				"obsidianmd/no-plugin-as-component": "error",
				"obsidianmd/no-sample-code": "error",
				"obsidianmd/no-static-styles-assignment": "error",
				"obsidianmd/no-unsupported-api": ["error", ...(minAppVersion ? [{ minAppVersion }] : [])],
				"obsidianmd/no-view-references-in-plugin": "error",
				"obsidianmd/platform": "error",
				"obsidianmd/regex-lookbehind": "error",
				"obsidianmd/sample-names": "error",
				"obsidianmd/settings-tab/no-manual-html-headings": "error",
				"obsidianmd/settings-tab/no-problematic-settings-headings": "error",

				"@typescript-eslint/no-unsafe-argument": "warn",
				"@typescript-eslint/no-unsafe-assignment": "warn",
				"@typescript-eslint/no-unsafe-call": "warn",
				"@typescript-eslint/no-unsafe-member-access": "warn",
				"@typescript-eslint/no-unsafe-return": "warn",

				"@typescript-eslint/no-base-to-string": "off",
				"@typescript-eslint/restrict-template-expressions": "off",
				"no-undef": "off",
			},
		},
	];
}
