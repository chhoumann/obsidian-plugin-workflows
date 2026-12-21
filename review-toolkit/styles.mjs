// Stylelint profile of the Obsidian community directory review, from
// obsidianmd/obsidian-workflows v1.2.3 (8167caed39664214d82c86fdfa32e06d8d55f61d,
// src/lint.ts; MIT License, Copyright GitHub). The review lints the CSS files it
// is given, so the action's ignore globs for repository-wide discovery are left out.

import noUnsupportedBrowserFeatures from "stylelint-no-unsupported-browser-features";

// Oldest Electron that ships with each Obsidian installer the action knows.
const ELECTRON_VERSIONS = { 25: "1.4.5", 28: "1.5.8", 30: "1.6.5", 31: "1.7.4", 37: "1.9.12", 39: "1.11.4" };
const DEFAULT_ELECTRON = 39;

const versionNumber = (version) => {
	const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
	return major * 100_000 + minor * 1_000 + patch;
};

/** The newest Electron every Obsidian at or above minAppVersion is known to have. */
export function minElectronVersion(minAppVersion) {
	if (!minAppVersion) return DEFAULT_ELECTRON;
	const target = versionNumber(minAppVersion);
	let result = Math.min(...Object.keys(ELECTRON_VERSIONS).map(Number));
	for (const [electron, obsidian] of Object.entries(ELECTRON_VERSIONS)) {
		if (versionNumber(obsidian) <= target) result = Math.max(result, Number(electron));
	}
	return result;
}

/** @param {string | undefined} minAppVersion */
export function stylelintConfig(minAppVersion) {
	return {
		plugins: [noUnsupportedBrowserFeatures],
		ignoreDisables: true,
		rules: {
			"function-url-scheme-disallowed-list": [
				["http", "https", "file"],
				{
					severity: "error",
					message:
						"External URLs are not allowed in themes. To embed images & fonts encode them as base64 <https://docs.obsidian.md/Themes/App+themes/Embed+fonts+and+images+in+your+theme>",
				},
			],
			"function-url-scheme-allowed-list": ["data"],
			"declaration-no-important": [
				true,
				{
					severity: "warning",
					message: "Avoid !important - override styles by increasing selector specificity or using CSS variables instead.",
				},
			],
			"color-named": [
				"never",
				{
					severity: "warning",
					message:
						"Use hex colors or Obsidian CSS variables instead of named colors to ensure proper light/dark theme support. <https://docs.obsidian.md/Reference/CSS+variables/CSS+variables>",
				},
			],
			"declaration-block-no-duplicate-properties": [true, { severity: "warning" }],
			"plugin/no-unsupported-browser-features": [
				true,
				{
					severity: "warning",
					browsers: [`electron >= ${minElectronVersion(minAppVersion)}`],
					ignore: ["css-nesting", "css-cascade-layers"],
				},
			],
			"selector-pseudo-class-disallowed-list": [
				["has"],
				{
					severity: "warning",
					message: "Avoid :has() - it can cause significant performance issues due to broad selector invalidation.",
				},
			],
			"selector-pseudo-class-no-unknown": [true, { ignorePseudoClasses: ["global", "local"], severity: "warning" }],
			"selector-pseudo-element-no-unknown": [true, { severity: "warning" }],
			"selector-type-no-unknown": [true, { ignoreTypes: [], severity: "warning" }],
			"at-rule-no-unknown": [true, { ignoreAtRules: ["layer", "property", "container"], severity: "warning" }],
			"unit-no-unknown": [true, { severity: "warning" }],
			"property-disallowed-list": [["all"], { severity: "warning" }],
		},
	};
}
