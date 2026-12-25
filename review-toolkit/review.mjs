#!/usr/bin/env node
// Runs the Obsidian community directory checks that a plugin's own Oxlint or
// ESLint setup misses: five type-aware eslint-plugin-obsidianmd rules, the
// manifest, versions.json and license checks, and the Stylelint profile for
// shipped CSS. Errors fail the run; warnings are advisory.
//
//   node review.mjs [--root <plugin dir>] [--source <glob>]... [--css <file>]... [--json <file>]
//
// Exit codes: 0 no errors, 1 errors or files that could not be analyzed,
// 2 the review could not run.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { ESLint } from "eslint";
import obsidianmd from "eslint-plugin-obsidianmd";
import stylelint from "stylelint";
import tseslint from "typescript-eslint";
import { checkMetadata } from "./metadata.mjs";
import { stylelintConfig } from "./styles.mjs";

// Rule errors block; the promise and DOM helper rules are advisory. These five
// cover the type-aware review findings the syntax-only obsidian-policy rules
// cannot see.
const RULES = {
	"obsidianmd/no-unsupported-api": "error",
	"obsidianmd/no-plugin-as-component": "error",
	"obsidianmd/no-static-styles-assignment": "error",
	"obsidianmd/no-misused-promises": "warn",
	"obsidianmd/prefer-create-el": "warn",
};

const TEST_IGNORES = ["**/*.test.*", "**/*.spec.*", "**/tests/**", "**/__tests__/**", "**/__mocks__/**"];

class SetupError extends Error {}

/** @typedef {{ check: string; rule: string; severity: "error" | "warning"; message: string; file: string; line?: number; column?: number }} Finding */

async function lintSources(root, sources, minAppVersion) {
	const rules = { ...RULES };
	if (minAppVersion) rules["obsidianmd/no-unsupported-api"] = ["error", { minAppVersion }];
	const eslint = new ESLint({
		cwd: root,
		overrideConfigFile: true,
		cache: false,
		errorOnUnmatchedPattern: false,
		overrideConfig: [
			{
				files: ["**/*.{ts,tsx}"],
				ignores: TEST_IGNORES,
				languageOptions: {
					parser: tseslint.parser,
					parserOptions: { projectService: true, tsconfigRootDir: root },
				},
				linterOptions: { reportUnusedDisableDirectives: "off" },
				plugins: { obsidianmd },
				rules,
			},
		],
	});
	const results = await eslint.lintFiles(sources);
	/** @type {Finding[]} */
	const findings = [];
	for (const result of results) {
		for (const message of result.messages) {
			findings.push({
				check: "eslint",
				rule: message.fatal ? "parse-error" : (message.ruleId ?? "eslint"),
				severity: message.fatal || message.severity === 2 ? "error" : "warning",
				message: message.fatal ? `Could not analyze this file: ${message.message}` : message.message.replace(/\s+/g, " "),
				file: result.filePath,
				line: message.line,
				column: message.column,
			});
		}
	}
	return { files: results.length, findings };
}

async function lintStyles(root, cssFiles, minAppVersion) {
	const files = cssFiles.map((file) => path.resolve(root, file)).filter((file) => fs.existsSync(file));
	if (files.length === 0) return { files: 0, findings: [] };
	const { results } = await stylelint.lint({ files, cwd: root, config: stylelintConfig(minAppVersion), cache: false });
	/** @type {Finding[]} */
	const findings = [];
	for (const result of results) {
		for (const warning of [...result.parseErrors, ...result.warnings]) {
			findings.push({
				check: "stylelint",
				rule: warning.rule ?? "parse-error",
				severity: warning.severity === "error" || !warning.rule ? "error" : "warning",
				message: warning.text.replace(/ \([^()]+\)$/, ""),
				file: result.source ?? files[0],
				line: warning.line,
				column: warning.column,
			});
		}
	}
	return { files: files.length, findings };
}

function readManifest(root) {
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
		return typeof manifest === "object" && manifest !== null ? manifest : {};
	} catch {
		return {};
	}
}

// no-unsupported-api finds the API history in the project's own obsidian.d.ts
// and silently checks nothing without it.
function requireObsidianTypings(root) {
	try {
		createRequire(path.join(root, "package.json")).resolve("obsidian/obsidian.d.ts");
	} catch {
		throw new SetupError(
			`Could not resolve obsidian/obsidian.d.ts from ${root}. Install the plugin's dependencies, including the obsidian package, before the review.`,
		);
	}
}

/**
 * @param {{ root: string; sources: string[]; css: string[] }} options
 * @returns {Promise<{ files: { eslint: number; stylelint: number }; findings: Finding[] }>}
 */
async function review({ root, sources, css }) {
	if (!fs.existsSync(path.join(root, "manifest.json"))) {
		throw new SetupError(`No manifest.json in ${root}. Point --root at the plugin's root directory.`);
	}
	requireObsidianTypings(root);
	const { minAppVersion } = readManifest(root);
	const minApp = typeof minAppVersion === "string" ? minAppVersion : undefined;
	// eslint-plugin-obsidianmd reads manifest.json from the working directory.
	process.chdir(root);
	const eslint = await lintSources(root, sources, minApp);
	if (eslint.files === 0) {
		throw new SetupError(`No TypeScript files match ${sources.join(", ")} in ${root}. Pass the plugin's source globs with --source.`);
	}
	const metadata = checkMetadata(root).map((finding) => ({ check: "metadata", ...finding, file: path.join(root, finding.file) }));
	const styles = await lintStyles(root, css, minApp);
	return {
		files: { eslint: eslint.files, stylelint: styles.files },
		findings: [...eslint.findings, ...metadata, ...styles.findings],
	};
}

const escapeData = (value) => value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (value) => escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");

function report(result, base, sources, css) {
	const relative = (file) => path.relative(base, file) || ".";
	const sorted = [...result.findings].sort(
		(a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0),
	);
	const lines = [
		`Obsidian review: ${Object.keys(RULES).length} type-aware rules on ${result.files.eslint} files (${sources.join(", ")}), ` +
			`plugin metadata, Stylelint on ${result.files.stylelint} of ${css.length} CSS files (${css.join(", ")}).`,
	];
	for (const finding of sorted) {
		const location = `${relative(finding.file)}${finding.line ? `:${finding.line}:${finding.column ?? 1}` : ""}`;
		lines.push(`${location}  ${finding.severity}  ${finding.rule}  ${finding.message}`);
		if (process.env.GITHUB_ACTIONS === "true") {
			const properties = [`file=${escapeProperty(relative(finding.file))}`, `title=${escapeProperty(finding.rule)}`];
			if (finding.line) properties.push(`line=${finding.line}`, `col=${finding.column ?? 1}`);
			lines.push(`::${finding.severity} ${properties.join(",")}::${escapeData(finding.message)}`);
		}
	}
	const errors = sorted.filter((finding) => finding.severity === "error").length;
	const warnings = sorted.length - errors;
	lines.push(`${errors} errors, ${warnings} warnings.${errors ? " Errors fail the community directory review; fix them before submitting." : ""}`);
	return { text: lines.join("\n"), errors, warnings };
}

export async function runReview(args, base = process.cwd()) {
	const { values } = parseArgs({
		args,
		options: {
			root: { type: "string", default: "." },
			source: { type: "string", multiple: true },
			css: { type: "string", multiple: true },
			json: { type: "string" },
		},
	});
	const cwd = process.cwd();
	const root = path.resolve(base, values.root);
	const sources = values.source?.length ? values.source : ["src/**/*.{ts,tsx}"];
	const css = values.css?.length ? values.css : ["styles.css"];
	// The pinned caniuse data is the point of the pin; its age notice is noise.
	process.env.BROWSERSLIST_IGNORE_OLD_DATA = "1";
	let result;
	try {
		result = await review({ root, sources, css });
	} finally {
		process.chdir(cwd);
	}
	const { text, errors, warnings } = report(result, base, sources, css);
	if (values.json) {
		const findings = result.findings.map((finding) => ({ ...finding, file: path.relative(base, finding.file) }));
		fs.writeFileSync(path.resolve(base, values.json), `${JSON.stringify({ errors, warnings, files: result.files, findings }, null, "\t")}\n`);
	}
	return { status: errors > 0 ? 1 : 0, stdout: text };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
	try {
		const { status, stdout } = await runReview(process.argv.slice(2));
		console.log(stdout);
		process.exit(status);
	} catch (error) {
		console.error(error instanceof SetupError ? `Obsidian review could not run: ${error.message}` : error);
		process.exit(2);
	}
}
