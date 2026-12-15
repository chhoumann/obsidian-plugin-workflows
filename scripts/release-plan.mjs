import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import angular from "conventional-changelog-angular";
import { writeChangelogString } from "conventional-changelog-writer";
import { filterRevertedCommitsSync } from "conventional-commits-filter";
import { CommitParser } from "conventional-commits-parser";
import micromatch from "micromatch";
import {
	assertReleaseVersion,
	resolveReleaseConfig,
	validateCurrentVersionFiles,
} from "./release-contract.mjs";

/** @type {Array<{ type: string; scope?: string; release: "patch" }>} */
export const DEFAULT_RELEASE_RULES = [{ scope: "deps", type: "build", release: "patch" }];

const RELEASE_RULE_RELEASES = new Set([false, "major", "minor", "patch"]);
const preset = angular();

// A caller's rules replace the deps policy. Unmatched commits still use these
// v5 defaults, including the fields the parser accepts as commit metadata.
const BUILTIN_RULES = [
	{ breaking: true, release: "major" },
	{ tag: "Breaking", release: "major" },
	{ type: "@(feat|FEAT)", release: "minor" },
	{ tag: "@(FEATURE|Update|New)", release: "minor" },
	{ type: "@(fix|FIX|perf)", release: "patch" },
	{ revert: true, release: "patch" },
	{ component: "@(perf|deps)", release: "patch" },
	{ tag: "@(BUGFIX|SECURITY|Fix)", release: "patch" },
	{ emoji: ":@(racehorse|bug|penguin|apple|checkered_flag):", release: "patch" },
];

function parsedCommits(commits, options) {
	const parser = new CommitParser({ ...preset.parser, ...options });
	return filterRevertedCommitsSync(
		commits.filter(({ message }) => message).map((commit) => ({
			...commit,
			...parser.parse(commit.message),
		})),
	);
}

function matchRules(commit, rules) {
	let result;
	for (const { breaking, revert, release, ...fields } of rules) {
		if (breaking && !commit.notes.length) continue;
		if (revert && !commit.revert) continue;
		const matches = Object.entries(fields).every(([key, pattern]) => {
			const value = commit[key];
			return typeof value === "string" && typeof pattern === "string"
				? micromatch.isMatch(value, pattern)
				: value === pattern;
		});
		if (!matches) continue;
		// In v5 false clears an earlier match, a later rule can replace it,
		// and major ends evaluation for this commit.
		if (release === "major") return release;
		if (!result || release === false || release === "minor") result = release;
	}
	return result;
}

function analyzeCommits(commits, rules) {
	let result;
	for (const commit of parsedCommits(commits)) {
		const release = matchRules(commit, rules) ?? matchRules(commit, BUILTIN_RULES);
		if (release === "major") return release;
		if (release && (!result || release === "minor")) result = release;
	}
	return result;
}

function generateNotes(commits, url, previousTag, version, date) {
	// Normalize Git's scp-style remotes as well as HTTPS, git+https and SSH.
	const remote = url.replace(/\.git$/i, "").replace(/^([^/]+?):(?!\/\/)/, "ssh://$1/");
	const { protocol, hostname, port, pathname } = new URL(remote);
	const webPort = port && !protocol.includes("ssh") ? `:${port}` : "";
	const host = `${protocol.endsWith("http:") ? "http" : "https"}://${hostname}${webPort}`;
	const [, owner, repository] = /^\/([^/]+)\/(.+)$/.exec(pathname) ?? [];
	// Only the notes parser recognizes gh- references. They can otherwise
	// change which lines are part of the body matched by a release rule.
	return writeChangelogString(
		parsedCommits(commits, { issuePrefixes: ["#", "gh-"] }),
		{
			host, owner, repository, version, previousTag, currentTag: version,
			linkCompare: Boolean(previousTag),
			commit: "commit",
			issue: "issues",
		},
		{ ...preset.writer, finalizeContext: (context) => ({ ...context, date }) },
	);
}

/** @param {unknown} value @returns {Array<Record<string, unknown>>} */
function assertReleaseRules(value) {
	if (!Array.isArray(value)) {
		throw new Error("Release policy must be an array of release rules.");
	}
	for (const [index, rule] of value.entries()) {
		if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
			throw new Error(`Release rule at index ${index} must be an object.`);
		}
		if (!Object.hasOwn(rule, "release")) {
			throw new Error(`Release rule at index ${index} must declare a release outcome.`);
		}
		if (!RELEASE_RULE_RELEASES.has(rule.release)) {
			throw new Error(
				`Release rule at index ${index} must set release to false, "major", "minor", or "patch".`,
			);
		}
		const matcherKeys = Object.keys(rule).filter((key) => key !== "release");
		if (matcherKeys.length === 0) {
			throw new Error(
				`Release rule at index ${index} needs at least one matcher field besides release.`,
			);
		}
		for (const key of matcherKeys) {
			const matcher = rule[key];
			// The analyzer matches string fields (type, scope, subject, ...) and
			// boolean fields (breaking, revert), so both shapes are release rules.
			if (typeof matcher !== "boolean" && (typeof matcher !== "string" || !matcher)) {
				throw new Error(
					`Release rule at index ${index} must set ${key} to a non-empty string or boolean.`,
				);
			}
		}
	}
	return value;
}

/** @param {string | undefined | null} raw */
export function parseReleasePolicy(raw) {
	if (raw === undefined || raw === null || raw === "") return DEFAULT_RELEASE_RULES;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("Release policy must be valid JSON.");
	}
	return assertReleaseRules(parsed);
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
	}).trim();
}

/** @param {string} version */
function versionParts(version) {
	assertReleaseVersion(version);
	return version.split(".").map(Number);
}

/** @param {string} left @param {string} right */
function compareVersions(left, right) {
	const leftParts = versionParts(left);
	const rightParts = versionParts(right);
	for (let index = 0; index < 3; index += 1) {
		if (leftParts[index] !== rightParts[index]) {
			return leftParts[index] - rightParts[index];
		}
	}
	return 0;
}

/** @param {string} version @param {string} releaseType */
export function incrementVersion(version, releaseType) {
	const [major, minor, patchVersion] = versionParts(version);
	if (releaseType === "major") return `${major + 1}.0.0`;
	if (releaseType === "minor") return `${major}.${minor + 1}.0`;
	if (releaseType === "patch") return `${major}.${minor}.${patchVersion + 1}`;
	throw new Error(`Unsupported release type: ${releaseType}`);
}

/** @param {string} cwd */
function repositoryUrl(cwd) {
	const packageJson = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
	const value =
		typeof packageJson.repository === "string"
			? packageJson.repository
			: packageJson.repository?.url;
	if (typeof value !== "string" || !value) {
		throw new Error("package.json must provide a repository URL for release notes.");
	}
	return value;
}

/** @param {string} cwd @param {string | undefined} expectedVersion */
function latestStableTag(cwd, expectedVersion) {
	const output = git(cwd, ["tag", "--merged", "HEAD"]);
	let tags = output
		.split("\n")
		.map((tag) => tag.trim())
		.filter((tag) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag))
		.sort((left, right) => compareVersions(right, left));
	if (expectedVersion) {
		let expectedTagSha;
		try {
			expectedTagSha = execFileSync(
				"git",
				["rev-parse", "--verify", `${expectedVersion}^{commit}`],
				{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
			).trim();
		} catch {
			expectedTagSha = undefined;
		}
		if (expectedTagSha) {
			const head = git(cwd, ["rev-parse", "HEAD"]);
			if (expectedTagSha !== head) {
				throw new Error(
					`Existing expected tag ${expectedVersion} points to ${expectedTagSha}, not HEAD ${head}.`,
				);
			}
			tags = tags.filter((tag) => tag !== expectedVersion);
		}
	}
	return tags[0] ?? null;
}

/** @param {string} cwd @param {string | null} fromTag */
function commitsSince(cwd, fromTag) {
	const range = fromTag ? `${fromTag}..HEAD` : "HEAD";
	const hashes = git(cwd, ["rev-list", range])
		.split("\n")
		.map((hash) => hash.trim())
		.filter(Boolean);
	return hashes.map((hash) => {
		const fields = execFileSync(
			"git",
			["show", "-s", "--format=%H%x00%aN%x00%aE%x00%aI%x00%cI%x00%D%x00%B", hash],
			{ cwd, encoding: "utf8", maxBuffer: 1024 * 1024 },
		).split("\0");
		if (fields.length !== 7) throw new Error(`Unable to parse release commit ${hash}.`);
		const [commitHash, authorName, authorEmail, authorDate, committerDate, gitTags, message] =
			fields;
		return {
			authorDate,
			authorEmail,
			authorName,
			committerDate,
			gitTags: gitTags.trim(),
			hash: commitHash,
			message: message.trim(),
		};
	});
}

/**
 * @typedef {{
 *   cwd: string;
 *   packageManager?: string;
 *   expectedVersion?: string;
 *   notesGenerator?: typeof generateNotes;
 *   releaseRules?: Array<Record<string, unknown>>;
 * }} CalculatePlanOptions
 */

/** @param {CalculatePlanOptions} options */
export async function calculateReleasePlan(options) {
	const cwd = path.resolve(options.cwd);
	const config = resolveReleaseConfig({ packageManager: options.packageManager });
	const baseSha = git(cwd, ["rev-parse", "HEAD"]);
	const expectedVersion = options.expectedVersion
		? assertReleaseVersion(options.expectedVersion)
		: undefined;
	const lastTag = latestStableTag(cwd, expectedVersion);
	const currentVersion = validateCurrentVersionFiles(cwd, config).version;
	if (expectedVersion) {
		if (currentVersion !== expectedVersion) {
			throw new Error(
				`Synchronized version is ${currentVersion}, expected release ${expectedVersion}.`,
			);
		}
	} else if (!lastTag || currentVersion !== lastTag) {
		throw new Error(
			`Synchronized version ${currentVersion} does not match latest stable tag ${lastTag ?? "none"}.`,
		);
	}
	const previousVersion = lastTag ?? "0.0.0";
	const commits = commitsSince(cwd, lastTag);
	const releaseRules =
		options.releaseRules === undefined
			? DEFAULT_RELEASE_RULES
			: assertReleaseRules(options.releaseRules);
	const releaseType = analyzeCommits(commits, releaseRules);

	if (!releaseType) {
		return {
			baseSha,
			notes: "",
			release: false,
			releasePolicy: releaseRules,
			schemaVersion: 1,
		};
	}
	const version = incrementVersion(previousVersion, releaseType);
	const releaseDate = git(cwd, ["show", "-s", "--format=%cI", "HEAD"]).slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
		throw new Error("Unable to determine a stable release date from HEAD.");
	}
	const notesGenerator = options.notesGenerator ?? generateNotes;
	const generatedNotes = await notesGenerator(commits, repositoryUrl(cwd), lastTag, version, releaseDate);
	if (typeof generatedNotes !== "string") {
		throw new Error("Release notes generator did not return text.");
	}
	const notes = generatedNotes.trim() ? generatedNotes : `## ${version}\n\nMaintenance release.\n`;
	return {
		baseSha,
		nextVersion: version,
		notes,
		previousVersion: lastTag,
		release: true,
		releasePolicy: releaseRules,
		releaseType,
		schemaVersion: 1,
	};
}

/** @param {string[]} argv */
function parseArgs(argv) {
	/** @type {{ cwd: string; packageManager?: string; expectedVersion?: string; notesOutput?: string; output?: string; releasePolicy?: string }} */
	const options = { cwd: process.cwd() };
	for (let index = 0; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (!key?.startsWith("--") || value === undefined) {
			throw new Error(`Invalid release-plan argument near ${String(key)}.`);
		}
		if (key === "--cwd") options.cwd = value;
		else if (key === "--package-manager") options.packageManager = value;
		else if (key === "--expected-version") options.expectedVersion = value;
		else if (key === "--notes-output") options.notesOutput = value;
		else if (key === "--output") options.output = value;
		else if (key === "--release-policy") options.releasePolicy = value;
		else throw new Error(`Unknown release-plan option: ${key}`);
	}
	return options;
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const expectedVersion = options.expectedVersion
		? assertReleaseVersion(options.expectedVersion)
		: undefined;
	const plan = await calculateReleasePlan({
		cwd: path.resolve(options.cwd),
		expectedVersion,
		packageManager: options.packageManager,
		releaseRules: parseReleasePolicy(options.releasePolicy),
	});
	if (options.expectedVersion) {
		if (!plan.release || plan.nextVersion !== expectedVersion) {
			throw new Error(
				`Release plan version is ${plan.release ? plan.nextVersion : "none"}, expected ${expectedVersion}.`,
			);
		}
	}
	const serialized = `${JSON.stringify(plan, null, "\t")}\n`;
	if (options.output) fs.writeFileSync(path.resolve(options.output), serialized, { flag: "wx" });
	if (options.notesOutput) {
		fs.writeFileSync(path.resolve(options.notesOutput), plan.notes, { flag: "wx" });
	}
	console.log(JSON.stringify(plan));
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
	main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
