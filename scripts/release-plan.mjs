import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import conventionalCommits from "conventional-changelog-conventionalcommits";
import { writeChangelogString } from "conventional-changelog-writer";
import { filterRevertedCommitsSync } from "conventional-commits-filter";
import { CommitParser } from "conventional-commits-parser";
import micromatch from "micromatch";
import {
	assertReleaseVersion,
	compareVersions,
	isReleaseVersion,
	resolveReleaseConfig,
	validateCurrentVersionFiles,
} from "./release-contract.mjs";

/** @type {Array<{ type: string; scope?: string; release: "patch" }>} */
export const DEFAULT_RELEASE_RULES = [{ scope: "deps", type: "build", release: "patch" }];

const RELEASE_RULE_RELEASES = new Set([false, "major", "minor", "patch"]);
// Flags that, when true, require a breaking-change note or a revert. A false
// flag would impose no condition at all, so the policy rejects it.
const RELEASE_RULE_FLAGS = new Set(["breaking", "revert"]);
// Conventional Commits 1.0: a "!" before the colon, or a BREAKING CHANGE /
// BREAKING-CHANGE footer, marks a breaking change. The PR-title gate parses
// titles with this same preset, so both always agree on the header grammar.
const preset = conventionalCommits();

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

/**
 * Resolves package.json `repository` to the web host and path used for links.
 * Accepts URLs (https, git+https, ssh), scp-style remotes, and npm's GitHub
 * shorthands (`owner/repo`, `github:owner/repo`).
 * @param {string} url
 */
export function repositoryLinks(url) {
	const trimmed = url.trim().replace(/\.git$/i, "");
	const shorthand = /^(?:github:)?([\w.-]+)\/([\w.-]+)$/.exec(trimmed);
	// Normalize Git's scp-style remotes ([user@]host:path) to an ssh URL.
	const remote = shorthand
		? `https://github.com/${shorthand[1]}/${shorthand[2]}`
		: trimmed.replace(/^((?:[^/@:]+@)?[^/@:]+):(?!\/\/)/, "ssh://$1/");
	let parsed;
	try {
		parsed = new URL(remote);
	} catch {
		throw new Error(`Unsupported package.json repository for release notes: ${url}`);
	}
	const { protocol, hostname, port, pathname } = parsed;
	const [, owner, repository] = /^\/([^/]+)\/([^/]+)\/?$/.exec(pathname) ?? [];
	// A bare scheme such as gitlab:owner/repo parses as a URL with no host.
	if (!hostname.includes(".") || !owner || !repository) {
		throw new Error(`Unsupported package.json repository for release notes: ${url}`);
	}
	const webPort = port && !protocol.includes("ssh") ? `:${port}` : "";
	const host = `${protocol.endsWith("http:") ? "http" : "https"}://${hostname}${webPort}`;
	return { host, owner, repository };
}

function generateNotes(commits, url, previousTag, version, date) {
	const { host, owner, repository } = repositoryLinks(url);
	// Only the notes parser recognizes gh- references. They can otherwise
	// change which lines are part of the body matched by a release rule.
	return writeChangelogString(
		parsedCommits(commits, { issuePrefixes: ["#", "gh-"] }),
		{
			host, owner, repository, version, previousTag, currentTag: version,
			// The writer's default is "commits", GitHub's history page, not the commit.
			commit: "commit",
			linkCompare: Boolean(previousTag),
			linkReferences: true,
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
			if (RELEASE_RULE_FLAGS.has(key)) {
				if (matcher !== true) {
					throw new Error(`Release rule at index ${index} must set ${key} to true.`);
				}
			} else if (typeof matcher !== "string" || !matcher) {
				throw new Error(`Release rule at index ${index} must set ${key} to a non-empty string.`);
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

/** Runs a git command that prints one short value. @param {string} cwd @param {string[]} args */
function git(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * Streams git output whose size grows with the repository, one record at a time.
 * @param {string} cwd @param {string[]} args @param {string} terminator Ends every record.
 */
async function* gitRecords(cwd, args, terminator) {
	const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
	const closed = once(child, "close");
	let pending = "";
	for await (const chunk of child.stdout.setEncoding("utf8")) {
		const records = chunk.split(terminator);
		records[0] = pending + records[0];
		pending = records.pop();
		yield* records;
	}
	const [code, signal] = await closed;
	if (code !== 0) throw new Error(`git ${args[0]} failed with ${signal ?? `exit code ${code}`}.`);
}

/** @param {string} version @param {string} releaseType */
export function incrementVersion(version, releaseType) {
	const [major, minor, patchVersion] = assertReleaseVersion(version).split(".").map(Number);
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
async function latestStableTag(cwd, expectedVersion) {
	let tags = [];
	for await (const tag of gitRecords(cwd, ["tag", "--merged", "HEAD"], "\n")) {
		if (isReleaseVersion(tag)) tags.push(tag);
	}
	tags.sort((left, right) => compareVersions(right, left));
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

/**
 * Reads the commits a release covers, newest first. An expected release has
 * its version commit at HEAD already; that commit is the release itself, and
 * the maintainer may have edited its message, so it never counts as a change.
 * @param {string} cwd @param {string | null} fromTag @param {string | undefined} expectedVersion
 */
async function commitsSince(cwd, fromTag, expectedVersion) {
	const head = expectedVersion ? "HEAD^" : "HEAD";
	const format = "%H%x00%aN%x00%aE%x00%aI%x00%cI%x00%D%x00%B";
	const commits = [];
	let fields = [];
	// Git forbids NUL in commit messages, and -z ends each commit with one.
	for await (const field of gitRecords(
		cwd, ["log", "-z", `--format=${format}`, fromTag ? `${fromTag}..${head}` : head], "\0",
	)) {
		fields.push(field);
		if (fields.length < 7) continue;
		const [hash, authorName, authorEmail, authorDate, committerDate, gitTags, message] = fields;
		commits.push({
			authorDate,
			authorEmail,
			authorName,
			committerDate,
			gitTags: gitTags.trim(),
			hash,
			message: message.trim(),
		});
		fields = [];
	}
	if (fields.length > 0) throw new Error(`Unable to parse release commit ${fields[0]}.`);
	return commits;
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
	const lastTag = await latestStableTag(cwd, expectedVersion);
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
	const commits = await commitsSince(cwd, lastTag, expectedVersion);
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

/**
 * Validates a PR title with the planner's own parser and rules. The title
 * becomes the squash-merge commit, so a title this accepts is exactly a header
 * the planner reads, and `release` is the bump the title alone cuts under the
 * given policy. A `BREAKING CHANGE:` footer in the squash body can still raise
 * it to major. Any type is valid unless the caller restricts `types`.
 * @param {string} title
 * @param {{ types?: string[]; releaseRules?: Array<Record<string, unknown>> }} [options]
 */
export function checkTitle(title, options = {}) {
	const { types } = options;
	const releaseRules =
		options.releaseRules === undefined ? DEFAULT_RELEASE_RULES : assertReleaseRules(options.releaseRules);
	if (types && (types.length === 0 || !types.every((type) => /^\w+$/.test(type)))) {
		throw new Error("Allowed PR title types must be a non-empty list of words.");
	}
	const error = new Error(
		"PR title is not a Conventional Commit header (<type>[(scope)][!]: <subject>)." +
			(types ? ` Allowed types: ${types.join(", ")}.` : ""),
	);
	if (typeof title !== "string" || /[\r\n]/.test(title)) throw error;
	const [commit] = parsedCommits([{ message: title }]);
	if (!commit?.type || (types && !types.includes(commit.type)) || !commit.subject?.trim()) throw error;
	return {
		breaking: commit.notes.length > 0,
		release: analyzeCommits([{ message: title }], releaseRules) ?? false,
		scope: commit.scope ?? null,
		type: commit.type,
	};
}

/** @param {string} value */
function parseTypes(value) {
	return value.split(/[\n,]/).map((type) => type.trim()).filter(Boolean);
}

/**
 * @param {string[]} argv
 * @param {Record<string, string>} names Maps each --flag to its option key.
 */
function parseArgs(argv, names) {
	/** @type {Record<string, string>} */
	const options = {};
	for (let index = 0; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (!key?.startsWith("--") || value === undefined) {
			throw new Error(`Invalid release-plan argument near ${String(key)}.`);
		}
		const name = names[key.slice(2)];
		if (!name) throw new Error(`Unknown release-plan option: ${key}`);
		options[name] = value;
	}
	return options;
}

/** @param {string[]} argv */
function checkTitleCommand(argv) {
	const options = parseArgs(argv, { "release-policy": "releasePolicy", title: "title", types: "types" });
	if (options.title === undefined) throw new Error("Missing --title.");
	const result = checkTitle(options.title, {
		releaseRules: parseReleasePolicy(options.releasePolicy),
		types: options.types ? parseTypes(options.types) : undefined,
	});
	console.log(JSON.stringify(result));
}

/** @param {string[]} argv */
async function planCommand(argv) {
	const options = parseArgs(argv, {
		cwd: "cwd",
		"expected-version": "expectedVersion",
		"notes-output": "notesOutput",
		output: "output",
		"package-manager": "packageManager",
		"release-policy": "releasePolicy",
	});
	const expectedVersion = options.expectedVersion
		? assertReleaseVersion(options.expectedVersion)
		: undefined;
	const plan = await calculateReleasePlan({
		cwd: path.resolve(options.cwd ?? process.cwd()),
		expectedVersion,
		packageManager: options.packageManager,
		releaseRules: parseReleasePolicy(options.releasePolicy),
	});
	if (expectedVersion) {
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
	const [command, ...argv] = process.argv.slice(2);
	if (command === "check-title") {
		try {
			checkTitleCommand(argv);
		} catch (error) {
			// Only the message: a title must never reach the log as a stack trace.
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	} else {
		planCommand(process.argv.slice(2)).catch((error) => {
			console.error(error);
			process.exitCode = 1;
		});
	}
}
