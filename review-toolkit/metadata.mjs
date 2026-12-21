// Plugin metadata checks of the Obsidian community directory review: the
// manifest.json, versions.json and root license validators of
// obsidianmd/obsidian-workflows v1.2.3 (8167caed39664214d82c86fdfa32e06d8d55f61d,
// src/manifest.ts, src/manifest-location.ts, src/repo-checks.ts; MIT License,
// Copyright GitHub), ported to plain JavaScript for plugins only. Messages, rule
// IDs and severities match the action, with two exceptions noted below.

import fs from "node:fs";
import path from "node:path";

const SEMVER = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
const DISALLOWED_NAME_WORDS = ["obsidian", "plugin"];
const AUTHOR_PLACEHOLDERS = new Set(["your name", "author", "me", "unknown", "anonymous", "plugin author", "your-name"]);
const MANIFEST_FIELDS = new Set(["id", "name", "version", "description", "minAppVersion", "author", "authorUrl", "fundingUrl", "isDesktopOnly"]);
const RECOMMENDED_FIELDS = ["author", "minAppVersion", "isDesktopOnly"];
const EMAIL = /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const HTTP_URL = /https?:\/\/\S+/i;
const LICENSE_FILE_NAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "LICENCE.txt", "license", "license.md", "license.txt"];

/** @typedef {{ rule: string; severity: "error" | "warning"; message: string; file: string; line?: number }} Finding */

/** @returns {Finding} */
const error = (rule, message, file = "manifest.json") => ({ rule, severity: "error", message, file });
/** @returns {Finding} */
const warning = (rule, message, file = "manifest.json") => ({ rule, severity: "warning", message, file });

const isOptionalString = (value) => value === undefined || typeof value === "string";
const isFundingUrl = (value) =>
	value === undefined ||
	typeof value === "string" ||
	(typeof value === "object" && value !== null && Object.values(value).every((v) => typeof v === "string"));

function matchesSchema(manifest) {
	return (
		typeof manifest.id === "string" &&
		typeof manifest.name === "string" &&
		typeof manifest.version === "string" &&
		typeof manifest.description === "string" &&
		isOptionalString(manifest.author) &&
		isOptionalString(manifest.minAppVersion) &&
		isOptionalString(manifest.authorUrl) &&
		isFundingUrl(manifest.fundingUrl)
	);
}

const isBlank = (value) => typeof value !== "string" || value.trim().length === 0;
const missing = (field) => error("manifest-missing-required-field", `Plugin manifest is missing required field: ${field}.`);

function semver(value, field) {
	return SEMVER.test(value) ? [] : [error("manifest-invalid-semver", `${field} "${value}" is not valid semver (expected X.Y.Z).`)];
}

function bannedWords(value, field, rule) {
	const lower = value.toLowerCase();
	return DISALLOWED_NAME_WORDS.filter((word) => lower.includes(word)).map((word) => ({
		...error(rule, `${field} must not contain "${word}". Found in: "${value}".`),
		field: rule === "manifest-id-banned-word" ? "id" : "name",
	}));
}

function description(text, name) {
	const trimmed = text.trim();
	const lower = trimmed.toLowerCase();
	const lowerName = name.trim().toLowerCase();
	const findings = [];
	if (trimmed.length < 10) {
		findings.push(warning("manifest-description-too-short", `Description is too short (${trimmed.length} chars). Provide a meaningful description (10+ chars).`));
	}
	if (lower === lowerName) {
		findings.push(error("manifest-description-equals-name", "Plugin description must not be the same as its name."));
	}
	if (lowerName.length > 0 && lower.startsWith(lowerName)) {
		findings.push(warning("manifest-description-starts-with-name", "Plugin description should not start with the plugin name."));
	}
	if (/\b(?:this plugin|a plugin that|the plugin)\b/i.test(trimmed)) {
		findings.push(warning("manifest-description-self-reference", "Plugin description should not refer to itself as a plugin."));
	}
	if (trimmed.length > 250) {
		findings.push(error("manifest-description-too-long", `Plugin description is too long (${trimmed.length} chars). The maximum is 250 characters.`));
	}
	if (!/[.!?]$/.test(trimmed)) {
		findings.push(warning("manifest-description-punctuation", "Plugin description should end with a period, exclamation mark, or question mark."));
	}
	if (/obsidian/i.test(trimmed)) {
		findings.push(error("manifest-description-brand-name", "Plugin description must not contain the Obsidian brand name."));
	}
	return findings.map((finding) => ({ ...finding, field: "description" }));
}

function author(text) {
	const trimmed = text.trim();
	const findings = [];
	if (AUTHOR_PLACEHOLDERS.has(trimmed.toLowerCase())) {
		findings.push(error("manifest-author-placeholder", `Plugin manifest author must not use the placeholder "${trimmed}".`));
	}
	if (EMAIL.test(trimmed)) {
		findings.push(error("manifest-author-email", "Plugin manifest author must not contain an email address."));
	}
	if (HTTP_URL.test(trimmed)) {
		findings.push(error("manifest-author-url", "Plugin manifest author must not contain an HTTP or HTTPS URL."));
	}
	return findings.map((finding) => ({ ...finding, field: "author" }));
}

function url(value, field) {
	if (typeof value !== "string") return [];
	const topField = field.split(".")[0];
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		return [{ ...error("manifest-url-invalid", `${field} is not a valid URL: "${value}".`), field: topField }];
	}
	const findings = [];
	if (parsed.protocol !== "https:") findings.push(error("manifest-url-non-https", `${field} must use HTTPS. Got: "${value}".`));
	if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(parsed.hostname)) findings.push(error("manifest-url-raw-ip", `${field} must not use a bare IPv4 address.`));
	if (parsed.hostname === "obsidian.md" || parsed.hostname === "www.obsidian.md") {
		findings.push(error("manifest-url-obsidian", `${field} must not point to obsidian.md.`));
	}
	if (field === "authorUrl" && (parsed.hostname === "github.com" || parsed.hostname === "www.github.com")) {
		const segments = parsed.pathname.split("/").filter(Boolean);
		if (segments.length >= 2) {
			const repository = `${segments[0]}/${segments[1].replace(/\.git$/i, "")}`;
			if (process.env.GITHUB_REPOSITORY?.toLowerCase() === repository.toLowerCase()) {
				findings.push(warning("manifest-author-url-own-repo", "authorUrl should identify the author rather than the plugin repository."));
			}
			findings.push(warning("manifest-author-url-repo", "authorUrl should link to an author profile rather than a GitHub repository."));
		}
	}
	return findings.map((finding) => ({ ...finding, field: topField }));
}

/** @returns {Finding[]} */
function validateManifest(manifest) {
	const findings = [];
	if (isBlank(manifest.id)) {
		findings.push(missing("id"));
	} else {
		// The directory exempts the immutable IDs of listed plugins, and this
		// review cannot tell whether a plugin is listed, so it only warns.
		findings.push(
			...bannedWords(manifest.id, "Plugin ID", "manifest-id-banned-word").map((finding) => ({
				...finding,
				severity: "warning",
				message: `${finding.message} A listed plugin keeps its ID; new plugins must change it.`,
			})),
		);
	}

	if (isBlank(manifest.name)) {
		findings.push(missing("name"));
	} else {
		findings.push(...bannedWords(manifest.name, "Plugin name", "manifest-disallowed-name"));
		if (manifest.name.length > 50) {
			findings.push({ ...warning("manifest-name-too-long", `Plugin manifest name is too long (${manifest.name.length} chars). The maximum is 50 characters.`), field: "name" });
		}
		const upper = manifest.name.match(/[A-Z]/g)?.length ?? 0;
		if (upper >= 2 && manifest.name === manifest.name.toUpperCase()) {
			findings.push({ ...warning("manifest-name-all-caps", "Plugin manifest name should not be written in all caps."), field: "name" });
		}
	}

	if (isBlank(manifest.version)) {
		findings.push(missing("version"));
	} else {
		findings.push(...semver(manifest.version, "version").map((finding) => ({ ...finding, field: "version" })));
		if (manifest.version === "0.0.0") {
			findings.push({ ...error("manifest-version-placeholder", "Plugin manifest version must not use the 0.0.0 placeholder."), field: "version" });
		}
	}

	if (isBlank(manifest.description)) {
		findings.push(missing("description"));
	} else {
		findings.push(...description(manifest.description, typeof manifest.name === "string" ? manifest.name : ""));
	}

	if (typeof manifest.minAppVersion === "string" && manifest.minAppVersion) {
		findings.push(...semver(manifest.minAppVersion, "minAppVersion").map((finding) => ({ ...finding, field: "minAppVersion" })));
	}
	if (typeof manifest.author === "string") findings.push(...author(manifest.author));
	if (Object.hasOwn(manifest, "isDesktopOnly") && typeof manifest.isDesktopOnly !== "boolean") {
		findings.push({ ...error("manifest-is-desktop-only-type", "Plugin manifest field isDesktopOnly must be a boolean."), field: "isDesktopOnly" });
	}
	findings.push(...url(manifest.authorUrl, "authorUrl"));
	if (typeof manifest.fundingUrl === "string") {
		findings.push(...url(manifest.fundingUrl, "fundingUrl"));
	} else if (typeof manifest.fundingUrl === "object" && manifest.fundingUrl !== null) {
		for (const [platform, value] of Object.entries(manifest.fundingUrl)) findings.push(...url(value, `fundingUrl.${platform}`));
	}
	for (const field of Object.keys(manifest)) {
		if (!MANIFEST_FIELDS.has(field)) {
			findings.push({ ...warning("manifest-unknown-field", `Plugin manifest contains unknown field: ${field}.`), field });
		}
	}
	for (const field of RECOMMENDED_FIELDS) {
		if (!Object.hasOwn(manifest, field)) {
			findings.push(warning("manifest-missing-recommended-field", `Plugin manifest is missing recommended field: ${field}.`));
		}
	}
	return findings;
}

function validateVersions(root) {
	const file = path.join(root, "versions.json");
	if (!fs.existsSync(file)) return [];
	let data;
	try {
		data = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return [error("versions-invalid-json", "versions.json is not valid JSON.", "versions.json")];
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return [error("versions-invalid-format", "versions.json must be a JSON object mapping plugin versions to minimum app versions.", "versions.json")];
	}
	const findings = [];
	for (const [pluginVersion, minApp] of Object.entries(data)) {
		if (!SEMVER.test(pluginVersion)) {
			findings.push(warning("versions-invalid-semver", `versions.json key "${pluginVersion}" is not valid semver.`, "versions.json"));
		}
		if (typeof minApp !== "string" || !SEMVER.test(minApp)) {
			findings.push(warning("versions-invalid-semver", `versions.json value for "${pluginVersion}" is not a valid semver string.`, "versions.json"));
		}
	}
	return findings;
}

/** Points each manifest finding that names a field at the line declaring it. */
function locate(source, findings) {
	const lines = source.split(/\r?\n/);
	return findings.map(({ field, ...finding }) => {
		if (field === undefined) return finding;
		const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const index = lines.findIndex((line) => new RegExp(`^\\s*"${escaped}"\\s*:`).test(line));
		return index < 0 ? finding : { ...finding, line: index + 1 };
	});
}

/**
 * Runs the directory's plugin metadata checks on a plugin root.
 * The action's README checks and its package.json license-family warning are
 * not part of this review.
 * @param {string} root
 * @returns {Finding[]}
 */
export function checkMetadata(root) {
	const findings = [];
	let source;
	let manifest;
	try {
		source = fs.readFileSync(path.join(root, "manifest.json"), "utf8");
		manifest = JSON.parse(source);
	} catch {
		manifest = null;
	}
	if (manifest === null || typeof manifest !== "object") {
		findings.push(error("manifest-invalid-json", "manifest.json not found or is not valid JSON."));
	} else if (!matchesSchema(manifest)) {
		findings.push(
			error(
				"manifest-schema-invalid",
				"manifest.json does not match the plugin schema. Required fields: id (string), name (string), version (string), description (string).",
			),
		);
	} else {
		findings.push(...locate(source, validateManifest(manifest)), ...validateVersions(root));
	}
	if (!LICENSE_FILE_NAMES.some((name) => fs.existsSync(path.join(root, name)))) {
		findings.push(error("license-missing", "No LICENSE file found in the repository root.", "LICENSE"));
	}
	return findings;
}
