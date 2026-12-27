#!/usr/bin/env node
// Runs the Obsidian community directory review on a plugin repository: the
// directory's type-aware ESLint profile and Stylelint profile over the whole
// tree, and the manifest, versions.json and license checks. Errors fail the
// run; warnings are advisory.
//
//   node review.mjs [--root <plugin dir>] [--json <file>]
//
// Exit codes: 0 no errors, 1 errors, 2 the review could not run.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { ESLint } from "eslint";
import stylelint from "stylelint";
import { checkMetadata } from "./metadata.mjs";
import { IGNORES, eslintConfig } from "./sources.mjs";
import { stylelintConfig } from "./styles.mjs";

class SetupError extends Error {}

/** @typedef {{ check: string; rule: string; severity: "error" | "warning"; message: string; file: string; line?: number; column?: number }} Finding */

async function lintSources(root, minAppVersion) {
	// The plugin reads manifest.json from the working directory when it loads.
	const { default: obsidianmd } = await import("eslint-plugin-obsidianmd");
	const eslint = new ESLint({
		cwd: root,
		overrideConfigFile: true,
		cache: false,
		errorOnUnmatchedPattern: false,
		overrideConfig: eslintConfig(obsidianmd, root, minAppVersion),
	});
	const results = await eslint.lintFiles(["."]);
	/** @type {Finding[]} */
	const findings = [];
	for (const result of results) {
		for (const message of result.messages) {
			findings.push({
				check: "eslint",
				rule: message.fatal ? "parse-error" : (message.ruleId ?? "eslint"),
				// The directory cannot analyze such a file either, and does not reject the plugin for it.
				severity: !message.fatal && message.severity === 2 ? "error" : "warning",
				message: message.fatal ? `Could not analyze this file: ${message.message}` : message.message.replace(/\s+/g, " "),
				file: result.filePath,
				line: message.line,
				column: message.column,
			});
		}
	}
	const analyzed = results.filter((result) => /\.[jt]sx?$/.test(result.filePath) && result.fatalErrorCount === 0);
	return { files: analyzed.length, findings };
}

async function lintStyles(root, minAppVersion) {
	const { results } = await stylelint.lint({
		// The directory skips dist and build folders at any depth for CSS.
		files: ["**/*.css", ...[...IGNORES, "**/dist/**", "**/build/**"].map((pattern) => `!${pattern}`)],
		cwd: root,
		config: stylelintConfig(minAppVersion),
		cache: false,
		allowEmptyInput: true,
	});
	/** @type {Finding[]} */
	const findings = [];
	for (const result of results) {
		for (const warning of [...result.parseErrors, ...result.warnings]) {
			findings.push({
				check: "stylelint",
				rule: warning.rule ?? "parse-error",
				severity: warning.severity === "error" || !warning.rule ? "error" : "warning",
				message: warning.text.replace(/ \([^()]+\)$/, ""),
				file: result.source ?? root,
				line: warning.line,
				column: warning.column,
			});
		}
	}
	return { files: results.length, findings };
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
 * @param {string} root
 * @returns {Promise<{ files: { eslint: number; stylelint: number }; findings: Finding[] }>}
 */
async function review(root) {
	if (!fs.existsSync(path.join(root, "manifest.json"))) {
		throw new SetupError(`No manifest.json in ${root}. Point --root at the plugin's root directory.`);
	}
	requireObsidianTypings(root);
	const { minAppVersion } = readManifest(root);
	const minApp = typeof minAppVersion === "string" ? minAppVersion : undefined;
	process.chdir(root);
	const eslint = await lintSources(root, minApp);
	if (eslint.files === 0) {
		throw new SetupError(`Could not analyze any source file in ${root}. The review needs a tsconfig.json that includes the plugin's sources.`);
	}
	const metadata = checkMetadata(root).map((finding) => ({ check: "metadata", ...finding, file: path.join(root, finding.file) }));
	const styles = await lintStyles(root, minApp);
	return {
		files: { eslint: eslint.files, stylelint: styles.files },
		findings: [...eslint.findings, ...metadata, ...styles.findings],
	};
}

const escapeData = (value) => value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (value) => escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");

function report(result, base) {
	const relative = (file) => path.relative(base, file) || ".";
	const sorted = [...result.findings].sort(
		(a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0),
	);
	const lines = [
		`Obsidian review: ESLint on ${result.files.eslint} source files, Stylelint on ${result.files.stylelint} CSS files, plugin metadata.`,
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
			json: { type: "string" },
		},
	});
	const cwd = process.cwd();
	const root = path.resolve(base, values.root);
	// The pinned caniuse data is the point of the pin; its age notice is noise.
	process.env.BROWSERSLIST_IGNORE_OLD_DATA = "1";
	let result;
	try {
		result = await review(root);
	} finally {
		process.chdir(cwd);
	}
	const { text, errors, warnings } = report(result, base);
	if (values.json) {
		const findings = result.findings.map((finding) => ({ ...finding, file: path.relative(base, finding.file) }));
		fs.writeFileSync(path.resolve(base, values.json), `${JSON.stringify({ errors, warnings, files: result.files, findings }, null, "\t")}\n`);
	}
	return { status: errors > 0 ? 1 : 0, stdout: text };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
	// Set the exit code and let Node exit on its own: process.exit() drops the
	// output a pipe has not taken yet.
	try {
		const { status, stdout } = await runReview(process.argv.slice(2));
		console.log(stdout);
		process.exitCode = status;
	} catch (error) {
		console.error(error instanceof SetupError ? `Obsidian review could not run: ${error.message}` : error);
		process.exitCode = 2;
	}
}
