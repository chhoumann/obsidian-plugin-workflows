import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// The version files and release assets are package-manager dependent:
// - npm ships a package-lock.json whose version fields must move with the
//   release, so an npm repo synchronizes four files.
// - a pnpm version bump never touches pnpm-lock.yaml (it records no root
//   version), so a pnpm repo synchronizes three files and no lockfile.
// release-assets vary independently (some plugins ship styles.css), so they are
// passed in rather than derived.

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DEFAULT_ASSETS = ["main.js", "manifest.json"];
const PAYLOAD_METADATA_FILES = ["release-assets.json", "release-context.json", "release-notes.md"];

// Release identity: every stage derives branch names, titles and provenance
// markers from these helpers, so prepare, validate and release cannot disagree.

/** @param {unknown} value */
export function isReleaseVersion(value) {
	return typeof value === "string" && SEMVER_PATTERN.test(value);
}

/** @param {unknown} value @param {string} label */
export function assertCommitSha(value, label) {
	if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) {
		throw new Error(`${label} must be a full lowercase commit SHA: ${String(value)}`);
	}
	return value;
}

/** @param {unknown} value */
export function assertPluginName(value) {
	if (typeof value !== "string" || !/^[a-z0-9-]+$/.test(value)) {
		throw new Error(`plugin-name must match [a-z0-9-]+: ${String(value)}`);
	}
	return value;
}

/** @param {unknown} value @param {string} label */
export function assertPullNumber(value, label) {
	const text = String(value);
	if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
		throw new Error(`${label} must be a positive PR number: ${text}`);
	}
	return Number(text);
}

/** @param {string} version */
export function releaseTitle(version) {
	return `release(version): Release ${version}`;
}

/** @param {string} version */
export function releaseBranch(version) {
	return `release/${version}`;
}

/** @param {string} version */
export function recoveryBranch(version) {
	return `release-run/${version}`;
}

/** @param {string} ref A head ref such as release/1.2.3. @returns {string | null} */
export function releaseBranchVersion(ref) {
	const version = typeof ref === "string" && ref.startsWith("release/") ? ref.slice(8) : "";
	return isReleaseVersion(version) ? version : null;
}

/** @param {string} plugin @param {string} version @param {string} baseSha */
export function releaseCommitMessage(plugin, version, baseSha) {
	return `${releaseTitle(version)}\n\n${plugin}-release-commit schema=1 version=${version} base=${baseSha}`;
}

/** @param {string} plugin @param {string} version @param {string} baseSha */
export function releasePrMarker(plugin, version, baseSha) {
	return `<!-- ${plugin}-release-pr schema=1 version=${version} base=${baseSha} -->`;
}

/**
 * Every provenance marker for this plugin and version in a PR body. The body
 * also carries commit-derived notes, so callers require exactly one.
 * @param {string} plugin @param {string} version @param {string} body
 * @returns {string[]} The recorded base SHAs.
 */
export function releasePrMarkerBases(plugin, version, body) {
	const pattern = new RegExp(
		`<!-- ${plugin}-release-pr schema=1 version=${version.replaceAll(".", "\\.")} base=([0-9a-f]{40}) -->`,
		"g",
	);
	return [...body.matchAll(pattern)].map((match) => match[1]);
}

/**
 * @param {{ packageManager?: string; assets?: string[] }} [input]
 * @returns {{ packageManager: "npm" | "pnpm"; lockfile: string | null; files: string[]; assets: string[] }}
 */
export function resolveReleaseConfig(input = {}) {
	const packageManager = input.packageManager ?? "npm";
	let lockfile;
	if (packageManager === "npm") {
		lockfile = "package-lock.json";
	} else if (packageManager === "pnpm") {
		lockfile = null;
	} else {
		throw new Error(`Unsupported package manager: ${packageManager}`);
	}
	const files = ["package.json"];
	if (lockfile) files.push(lockfile);
	files.push("manifest.json", "versions.json");

	const assets = input.assets ?? DEFAULT_ASSETS;
	if (
		!Array.isArray(assets) ||
		assets.length === 0 ||
		!assets.every((name) => typeof name === "string" && name.length > 0) ||
		new Set(assets).size !== assets.length
	) {
		throw new Error("Release assets must be a non-empty list of distinct file names.");
	}
	if (!assets.includes("main.js") || !assets.includes("manifest.json")) {
		throw new Error("Release assets must include main.js and manifest.json.");
	}
	return { assets, files, lockfile, packageManager };
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {asserts value is Record<string, unknown>}
 */
function assertRecord(value, label) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} must be a JSON object.`);
	}
}

/** @param {unknown} value */
export function assertReleaseVersion(value) {
	if (typeof value !== "string" || !SEMVER_PATTERN.test(value)) {
		throw new Error(`Invalid release version: ${String(value)}`);
	}
	return value;
}

/**
 * Obsidian's manifest.minAppVersion (and every versions.json value) is a stable
 * semantic version. Asserting the shape lets the release gate compare floors.
 * @param {unknown} value
 * @param {string} label
 */
export function assertMinAppVersion(value, label) {
	if (typeof value !== "string" || !SEMVER_PATTERN.test(value)) {
		throw new Error(`${label} minAppVersion must be a stable semantic version.`);
	}
	return value;
}

/**
 * @param {Record<string, unknown>} versions
 * @param {string} version
 * @param {string} label
 */
function recordedMinAppVersion(versions, version, label) {
	const value = versions[version];
	if (typeof value !== "string" || !value) {
		throw new Error(`${label} versions.json does not record ${version}.`);
	}
	return assertMinAppVersion(value, `${label} recorded`);
}

/**
 * A commit on the default branch may raise manifest.minAppVersion ahead of the
 * next release; versions.json records the new floor only when that release
 * materializes. The manifest floor must therefore equal the recorded floor or
 * exceed it - it may never fall below what was already published.
 * @param {string} recorded
 * @param {string} manifest
 * @param {string} label
 */
export function assertPendingMinAppVersion(recorded, manifest, label) {
	if (manifest !== recorded && compareVersions(manifest, recorded) <= 0) {
		throw new Error(
			`${label} minAppVersion must increase from the released compatibility floor.`,
		);
	}
}

/**
 * @param {string} root
 * @param {string} fileName
 * @param {ReturnType<typeof resolveReleaseConfig>} config
 */
function safeFilePath(root, fileName, config) {
	if (!config.files.includes(fileName) && !config.assets.includes(fileName)) {
		throw new Error(`Unsupported release file: ${fileName}`);
	}
	const resolvedRoot = path.resolve(root);
	const resolvedFile = path.resolve(resolvedRoot, fileName);
	if (path.dirname(resolvedFile) !== resolvedRoot) {
		throw new Error(`Release file escapes its root: ${fileName}`);
	}
	return resolvedFile;
}

/** @param {string} filePath */
function readRegularFile(filePath) {
	const stat = fs.lstatSync(filePath);
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error(`Release input must be a regular file: ${filePath}`);
	}
	return fs.readFileSync(filePath);
}

/**
 * @param {string} root
 * @param {string} fileName
 * @param {ReturnType<typeof resolveReleaseConfig>} config
 */
function readJson(root, fileName, config) {
	const filePath = safeFilePath(root, fileName, config);
	const value = /** @type {unknown} */ (JSON.parse(readRegularFile(filePath).toString("utf8")));
	assertRecord(value, fileName);
	return value;
}

/**
 * @param {string} filePath
 * @param {Record<string, unknown>} value
 */
function writeJson(filePath, value) {
	fs.writeFileSync(filePath, `${JSON.stringify(value, null, "\t")}\n`, {
		encoding: "utf8",
		flag: "wx",
	});
}

/** @param {Buffer} contents */
function fileMetadata(contents) {
	return {
		sha256: crypto.createHash("sha256").update(contents).digest("hex"),
		size: contents.byteLength,
	};
}

/**
 * @param {Record<string, unknown>} packageLock
 * @param {string} label
 */
function lockRootPackage(packageLock, label) {
	assertRecord(packageLock.packages, `${label}.packages`);
	const rootPackage = packageLock.packages[""];
	assertRecord(rootPackage, `${label}.packages[""]`);
	return rootPackage;
}

/**
 * Reads and asserts the synchronized version across every versioned file for the
 * configured package manager (package.json + manifest.json always; the npm
 * lockfile's top-level and root-package versions when present).
 * @param {Record<string, unknown> | null} packageLock
 * @param {Record<string, unknown>} packageJson
 * @param {Record<string, unknown>} manifest
 * @param {ReturnType<typeof resolveReleaseConfig>} config
 * @param {string} label
 * @returns {string}
 */
function assertSynchronizedVersion(packageJson, packageLock, manifest, config, label) {
	const versions = [packageJson.version, manifest.version];
	if (config.lockfile) {
		if (!packageLock) throw new Error(`${label} is missing its lockfile.`);
		versions.push(packageLock.version, lockRootPackage(packageLock, label).version);
	}
	if (!versions.every((version) => typeof version === "string" && version === versions[0])) {
		throw new Error(`${label} version fields are not synchronized.`);
	}
	return assertReleaseVersion(versions[0]);
}

/** @param {string} left @param {string} right */
export function compareVersions(left, right) {
	const leftParts = assertReleaseVersion(left).split(".").map(Number);
	const rightParts = assertReleaseVersion(right).split(".").map(Number);
	for (let index = 0; index < 3; index += 1) {
		if (leftParts[index] !== rightParts[index]) {
			return leftParts[index] - rightParts[index];
		}
	}
	return 0;
}

/**
 * @param {string} root
 * @param {ReturnType<typeof resolveReleaseConfig>} config
 */
export function validateCurrentVersionFiles(root, config) {
	const packageJson = readJson(root, "package.json", config);
	const manifest = readJson(root, "manifest.json", config);
	const versions = readJson(root, "versions.json", config);
	const packageLock = config.lockfile ? readJson(root, config.lockfile, config) : null;
	const version = assertSynchronizedVersion(packageJson, packageLock, manifest, config, "current");
	const manifestMinAppVersion = assertMinAppVersion(manifest.minAppVersion, "current manifest");
	const recorded = recordedMinAppVersion(versions, version, "Current");
	assertPendingMinAppVersion(recorded, manifestMinAppVersion, "Current");
	return { minAppVersion: manifestMinAppVersion, version };
}

/**
 * @param {{ root: string; out: string; version: string; baseSha: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function materializeVersionFiles(options) {
	const config = options.config;
	const version = assertReleaseVersion(options.version);
	assertCommitSha(options.baseSha, "Base SHA");

	const outputRoot = path.resolve(options.out);
	fs.mkdirSync(outputRoot, { recursive: true });
	const outputStat = fs.lstatSync(outputRoot);
	if (!outputStat.isDirectory() || outputStat.isSymbolicLink()) {
		throw new Error(`Release output must be a real directory: ${outputRoot}`);
	}
	if (fs.readdirSync(outputRoot).length > 0) {
		throw new Error(`Release output directory must be empty: ${outputRoot}`);
	}

	const packageJson = structuredClone(readJson(options.root, "package.json", config));
	const manifest = structuredClone(readJson(options.root, "manifest.json", config));
	const versions = structuredClone(readJson(options.root, "versions.json", config));
	const packageLock = config.lockfile
		? structuredClone(readJson(options.root, config.lockfile, config))
		: null;
	const currentVersion = assertSynchronizedVersion(
		packageJson,
		packageLock,
		manifest,
		config,
		"source",
	);
	if (compareVersions(version, currentVersion) <= 0) {
		throw new Error(`Release version ${version} must be newer than ${currentVersion}.`);
	}
	const sourceMinAppVersion = assertMinAppVersion(manifest.minAppVersion, "source manifest");
	assertPendingMinAppVersion(
		recordedMinAppVersion(versions, currentVersion, "Source"),
		sourceMinAppVersion,
		"Source",
	);
	if (Object.prototype.hasOwnProperty.call(versions, version)) {
		throw new Error(`versions.json already contains ${version}.`);
	}

	packageJson.version = version;
	manifest.version = version;
	versions[version] = manifest.minAppVersion;
	if (packageLock) {
		packageLock.version = version;
		lockRootPackage(packageLock, "package-lock.json").version = version;
	}

	const values = new Map([
		["package.json", packageJson],
		["manifest.json", manifest],
		["versions.json", versions],
	]);
	if (config.lockfile && packageLock) values.set(config.lockfile, packageLock);
	const files = [];
	for (const fileName of config.files) {
		const outputPath = safeFilePath(outputRoot, fileName, config);
		const value = values.get(fileName);
		if (!value) throw new Error(`Missing materialized value for ${fileName}.`);
		writeJson(outputPath, value);
		const contents = readRegularFile(outputPath);
		files.push({ name: fileName, ...fileMetadata(contents) });
	}

	const metadata = {
		baseSha: options.baseSha,
		files,
		schemaVersion: 1,
		version,
	};
	writeJson(path.join(outputRoot, "release-version-files.json"), metadata);
	return metadata;
}

/**
 * @param {Record<string, unknown>} candidate
 * @param {Record<string, unknown>} baseline
 * @param {string} field
 */
function equalExceptField(candidate, baseline, field) {
	const normalized = structuredClone(candidate);
	normalized[field] = baseline[field];
	return isDeepStrictEqual(normalized, baseline);
}

/**
 * @param {{ baseRoot: string; candidateRoot: string; version: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function validateVersionFiles(options) {
	const config = options.config;
	const version = assertReleaseVersion(options.version);
	const basePackage = readJson(options.baseRoot, "package.json", config);
	const nextPackage = readJson(options.candidateRoot, "package.json", config);
	const baseManifest = readJson(options.baseRoot, "manifest.json", config);
	const nextManifest = readJson(options.candidateRoot, "manifest.json", config);
	const baseVersions = readJson(options.baseRoot, "versions.json", config);
	const nextVersions = readJson(options.candidateRoot, "versions.json", config);
	const baseLock = config.lockfile ? readJson(options.baseRoot, config.lockfile, config) : null;
	const nextLock = config.lockfile
		? readJson(options.candidateRoot, config.lockfile, config)
		: null;

	const baseVersion = assertSynchronizedVersion(basePackage, baseLock, baseManifest, config, "base");
	assertSynchronizedVersion(nextPackage, nextLock, nextManifest, config, "candidate");
	if (compareVersions(version, baseVersion) <= 0) {
		throw new Error(`Release version ${version} must be newer than ${baseVersion}.`);
	}
	const baseMinAppVersion = assertMinAppVersion(baseManifest.minAppVersion, "base");
	const nextMinAppVersion = assertMinAppVersion(nextManifest.minAppVersion, "candidate");
	if (compareVersions(nextMinAppVersion, baseMinAppVersion) < 0) {
		throw new Error(
			`Release minAppVersion ${nextMinAppVersion} must not be lower than base ${baseMinAppVersion}.`,
		);
	}
	assertPendingMinAppVersion(
		recordedMinAppVersion(baseVersions, baseVersion, "Base"),
		baseMinAppVersion,
		"Base",
	);
	if (nextPackage.version !== version) {
		throw new Error(`Candidate version is ${String(nextPackage.version)}, expected ${version}.`);
	}
	if (!equalExceptField(nextPackage, basePackage, "version")) {
		throw new Error("package.json changed outside its version field.");
	}
	if (config.lockfile && baseLock && nextLock) {
		const normalizedLock = structuredClone(nextLock);
		normalizedLock.version = baseLock.version;
		lockRootPackage(normalizedLock, "candidate package-lock.json").version = lockRootPackage(
			baseLock,
			"base package-lock.json",
		).version;
		if (!isDeepStrictEqual(normalizedLock, baseLock)) {
			throw new Error("package-lock.json changed outside its version fields.");
		}
	}
	if (!equalExceptField(nextManifest, baseManifest, "version")) {
		throw new Error("manifest.json changed outside its version field.");
	}
	if (Object.prototype.hasOwnProperty.call(baseVersions, version)) {
		throw new Error(`Base versions.json already contains ${version}.`);
	}
	if (nextVersions[version] !== nextManifest.minAppVersion) {
		throw new Error(`versions.json does not map ${version} to manifest minAppVersion.`);
	}
	const normalizedVersions = structuredClone(nextVersions);
	delete normalizedVersions[version];
	if (!isDeepStrictEqual(normalizedVersions, baseVersions)) {
		throw new Error("versions.json changed outside the new release entry.");
	}
	return { version };
}

/**
 * The release-time rule behind validatePreviousTagHistory and validateReleasedHistory:
 * the compatibility floor may only rise, and the recorded version history must
 * equal the release tag's.
 * @param {{ previousManifest: Record<string, unknown>; previousVersions: Record<string, unknown>; manifest: Record<string, unknown>; versions: Record<string, unknown> }} input
 */
function assertHistoryMatchesRelease(input) {
	const previousMinAppVersion = assertMinAppVersion(
		input.previousManifest.minAppVersion,
		"previous tag",
	);
	const baseMinAppVersion = assertMinAppVersion(input.manifest.minAppVersion, "base");
	if (compareVersions(baseMinAppVersion, previousMinAppVersion) < 0) {
		throw new Error(
			`Base minAppVersion ${baseMinAppVersion} must not be lower than previous release ${previousMinAppVersion}.`,
		);
	}
	const keys = new Set([...Object.keys(input.previousVersions), ...Object.keys(input.versions)]);
	const drift = [...keys]
		.filter(
			(key) =>
				Object.hasOwn(input.previousVersions, key) !== Object.hasOwn(input.versions, key) ||
				!isDeepStrictEqual(input.previousVersions[key], input.versions[key]),
		)
		.map((key) => {
			const released = JSON.stringify(input.previousVersions[key]) ?? "absent";
			const current = JSON.stringify(input.versions[key]) ?? "absent";
			return `${key} is ${current}, released ${released}`;
		});
	if (drift.length > 0) {
		throw new Error(
			`versions.json history diverges from the previous release tag: ${drift.join("; ")}.`,
		);
	}
	return { baseMinAppVersion, previousMinAppVersion };
}

/**
 * Cross-checks the base of a release against the previous published tag: the
 * compatibility floor may only rise, and the recorded version history must be
 * byte-identical (versions.json is append-only and only a release PR touches it,
 * so between two releases it cannot change). Defends against silent rewrites of
 * old history or a lowered minAppVersion slipped in between releases.
 * @param {{ previousRoot: string; baseRoot: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function validatePreviousTagHistory(options) {
	const config = options.config;
	return assertHistoryMatchesRelease({
		manifest: readJson(options.baseRoot, "manifest.json", config),
		previousManifest: readJson(options.previousRoot, "manifest.json", config),
		previousVersions: readJson(options.previousRoot, "versions.json", config),
		versions: readJson(options.baseRoot, "versions.json", config),
	});
}

/**
 * The CI-time form of validatePreviousTagHistory, so a PR that rewrites released
 * history fails its own checks instead of the next release. `root` is any commit
 * and `releasedRoot` holds the newest release tag in its history. A release
 * commit (its manifest version is not in the tag's versions.json yet) may add
 * exactly that version's entry; every other commit must match the tag.
 * @param {{ releasedRoot: string; root: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function validateReleasedHistory(options) {
	const config = options.config;
	const manifest = readJson(options.root, "manifest.json", config);
	const previousVersions = readJson(options.releasedRoot, "versions.json", config);
	const versions = structuredClone(readJson(options.root, "versions.json", config));
	const version = assertReleaseVersion(manifest.version);
	if (!Object.hasOwn(previousVersions, version)) delete versions[version];
	return assertHistoryMatchesRelease({
		manifest,
		previousManifest: readJson(options.releasedRoot, "manifest.json", config),
		previousVersions,
		versions,
	});
}

/**
 * @param {unknown} input
 * @param {ReturnType<typeof resolveReleaseConfig>} config
 */
export function validateReleasePr(input, config) {
	assertRecord(input, "release PR input");
	const version = assertReleaseVersion(input.version);
	const expectedFiles = [...config.files].sort();
	if (
		!Array.isArray(input.changedFiles) ||
		!input.changedFiles.every((file) => typeof file === "string") ||
		!isDeepStrictEqual([...input.changedFiles].sort(), expectedFiles)
	) {
		throw new Error(`Release PR must change exactly: ${config.files.join(", ")}.`);
	}
	if (input.baseRef !== (input.defaultBranch ?? "master")) {
		throw new Error("Release PR base must be the default branch.");
	}
	if (input.branch !== releaseBranch(version)) {
		throw new Error("Release PR branch/version mismatch.");
	}
	if (input.title !== releaseTitle(version)) {
		throw new Error("Release PR title/version mismatch.");
	}
	if (typeof input.repository !== "string" || input.headRepository !== input.repository) {
		throw new Error("Release PR must originate from this repository.");
	}
	return { version };
}

/**
 * Composes the full merged-release validation for the forensic validate stage
 * (stage 2): PR shape, release version-file diff, and previous-tag history.
 * The workflow downloads the version files at the base, release, and previous
 * tag commits into three roots; this function is the single semantic model so
 * the workflow forensics cannot drift from the contract.
 * @param {{ prInput: unknown; baseRoot: string; candidateRoot: string; previousRoot: string; packageName: string; manifestId: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function validateMergedRelease(options) {
	const config = options.config;
	const { version } = validateReleasePr(options.prInput, config);
	const basePackage = readJson(options.baseRoot, "package.json", config);
	const baseManifest = readJson(options.baseRoot, "manifest.json", config);
	const baseLock = config.lockfile ? readJson(options.baseRoot, config.lockfile, config) : null;
	if (basePackage.name !== options.packageName) {
		throw new Error(`Base package.json name must be ${options.packageName}.`);
	}
	if (baseManifest.id !== options.manifestId) {
		throw new Error(`Base manifest.json id must be ${options.manifestId}.`);
	}
	validateVersionFiles({
		baseRoot: options.baseRoot,
		candidateRoot: options.candidateRoot,
		config,
		version,
	});
	const previousPackage = readJson(options.previousRoot, "package.json", config);
	const previousManifest = readJson(options.previousRoot, "manifest.json", config);
	const previousVersions = readJson(options.previousRoot, "versions.json", config);
	const previousLock = config.lockfile
		? readJson(options.previousRoot, config.lockfile, config)
		: null;
	if (previousPackage.name !== options.packageName) {
		throw new Error(`Previous tag package.json name must be ${options.packageName}.`);
	}
	if (previousManifest.id !== options.manifestId) {
		throw new Error(`Previous tag manifest.json id must be ${options.manifestId}.`);
	}
	const baseVersion = assertSynchronizedVersion(basePackage, baseLock, baseManifest, config, "base");
	const previousVersion = assertSynchronizedVersion(
		previousPackage,
		previousLock,
		previousManifest,
		config,
		"previous tag",
	);
	if (previousVersion !== baseVersion) {
		throw new Error(`Previous tag version ${previousVersion} does not match base ${baseVersion}.`);
	}
	if (
		recordedMinAppVersion(previousVersions, previousVersion, "Previous tag") !==
		assertMinAppVersion(previousManifest.minAppVersion, "previous tag")
	) {
		throw new Error("Previous tag versions.json does not match its manifest minAppVersion.");
	}
	validatePreviousTagHistory({
		baseRoot: options.baseRoot,
		config,
		previousRoot: options.previousRoot,
	});
	return { baseVersion, version };
}

/**
 * @param {{ root: string; artifacts: string[]; output?: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function createArtifactManifest(options) {
	const config = options.config;
	if (!isDeepStrictEqual([...options.artifacts].sort(), [...config.assets].sort())) {
		throw new Error(`Release assets must be exactly: ${config.assets.join(", ")}.`);
	}
	const artifacts = options.artifacts.map((name) => {
		const contents = readRegularFile(safeFilePath(options.root, name, config));
		return { name, ...fileMetadata(contents) };
	});
	const manifest = { artifacts, schemaVersion: 1 };
	if (options.output) {
		const outputPath = path.resolve(options.output);
		const outputDirectory = fs.lstatSync(path.dirname(outputPath));
		if (!outputDirectory.isDirectory() || outputDirectory.isSymbolicLink()) {
			throw new Error(`Manifest output parent must be a real directory: ${options.output}`);
		}
		writeJson(outputPath, manifest);
	}
	return manifest;
}

/**
 * @typedef {{ baseSha: string; prNumber: number; releaseSha: string; repository: string; version: string }} ReleaseIdentity
 */

/** @param {ReleaseIdentity} identity @returns {ReleaseIdentity} */
function assertReleaseIdentity(identity) {
	assertRecord(identity, "release identity");
	if (typeof identity.repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(identity.repository)) {
		throw new Error(`Invalid release repository: ${String(identity.repository)}`);
	}
	return {
		baseSha: assertCommitSha(identity.baseSha, "Base SHA"),
		prNumber: assertPullNumber(identity.prNumber, "Release PR"),
		releaseSha: assertCommitSha(identity.releaseSha, "Release SHA"),
		repository: identity.repository,
		schemaVersion: 1,
		version: assertReleaseVersion(identity.version),
	};
}

/**
 * Records the validated release identity in the build payload, so attest and
 * publish can bind the downloaded bytes to the run that resolved them.
 * @param {{ output: string; identity: ReleaseIdentity }} options
 */
export function writeReleaseContext(options) {
	const context = assertReleaseIdentity(options.identity);
	writeJson(path.resolve(options.output), context);
	return context;
}

/**
 * Verifies a downloaded release payload before it is attested or published:
 * exactly the configured assets plus the payload metadata, all regular files,
 * a context equal to the validated identity, assets equal to their recorded
 * digests, a plugin manifest naming this release, and non-empty notes.
 * @param {{ root: string; identity: ReleaseIdentity; manifestId: string; config: ReturnType<typeof resolveReleaseConfig> }} options
 */
export function verifyReleasePayload(options) {
	const root = path.resolve(options.root);
	const expected = assertReleaseIdentity(options.identity);
	const assetNames = [...options.config.assets].sort();
	const entries = [...assetNames, ...PAYLOAD_METADATA_FILES].sort();
	if (!isDeepStrictEqual(fs.readdirSync(root).sort(), entries)) {
		throw new Error("Release payload contains unexpected or missing files.");
	}
	const read = (name) => readRegularFile(path.join(root, name));
	for (const name of entries) read(name);

	const context = JSON.parse(read("release-context.json").toString("utf8"));
	if (!isDeepStrictEqual(context, expected)) {
		throw new Error("Release context does not match the validated release identity.");
	}
	const manifest = JSON.parse(read("release-assets.json").toString("utf8"));
	assertRecord(manifest, "release-assets.json");
	if (
		manifest.schemaVersion !== 1 ||
		!Array.isArray(manifest.artifacts) ||
		!isDeepStrictEqual(manifest.artifacts.map((entry) => entry?.name).sort(), assetNames)
	) {
		throw new Error("Release asset manifest is invalid.");
	}
	/** @type {Map<string, { contents: Buffer; sha256: string; size: number }>} */
	const assets = new Map();
	for (const entry of manifest.artifacts) {
		const contents = read(entry.name);
		const metadata = fileMetadata(contents);
		if (entry.sha256 !== metadata.sha256 || entry.size !== metadata.size) {
			throw new Error(`Release asset does not match its manifest: ${entry.name}`);
		}
		assets.set(entry.name, { contents, ...metadata });
	}
	const pluginManifest = JSON.parse(read("manifest.json").toString("utf8"));
	if (pluginManifest?.id !== options.manifestId || pluginManifest?.version !== expected.version) {
		throw new Error("Plugin manifest identity does not match the expected release.");
	}
	const notes = read("release-notes.md").toString("utf8");
	if (!notes.trim()) throw new Error("Release notes are empty.");
	return { assets, notes };
}

/** @param {string[]} argv */
function parseOptions(argv) {
	const command = argv[0];
	/** @type {Record<string, string>} */
	const options = {};
	for (let index = 1; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (!key?.startsWith("--") || value === undefined) {
			throw new Error(`Invalid release-contract argument near ${String(key)}.`);
		}
		options[key.slice(2)] = value;
	}
	return { command, options };
}

/** @param {Record<string, string>} options @param {string} name */
function requiredOption(options, name) {
	const value = options[name];
	if (!value) throw new Error(`Missing --${name}.`);
	return value;
}

/** @param {Record<string, string>} options */
function configFromOptions(options) {
	return resolveReleaseConfig({
		assets: options.assets ? options.assets.split(",") : undefined,
		packageManager: options["package-manager"],
	});
}

/** @param {Record<string, string>} options @returns {ReleaseIdentity} */
function identityFromOptions(options) {
	return {
		baseSha: requiredOption(options, "base-sha"),
		prNumber: Number(requiredOption(options, "pr-number")),
		releaseSha: requiredOption(options, "release-sha"),
		repository: requiredOption(options, "repository"),
		version: requiredOption(options, "version"),
	};
}

async function main() {
	const { command, options } = parseOptions(process.argv.slice(2));
	let result;
	if (command === "files") {
		result = { files: configFromOptions(options).files };
	} else if (command === "materialize") {
		result = materializeVersionFiles({
			baseSha: requiredOption(options, "base-sha"),
			config: configFromOptions(options),
			out: requiredOption(options, "out"),
			root: requiredOption(options, "root"),
			version: requiredOption(options, "version"),
		});
	} else if (command === "validate-files") {
		result = validateVersionFiles({
			baseRoot: requiredOption(options, "base-root"),
			candidateRoot: requiredOption(options, "candidate-root"),
			config: configFromOptions(options),
			version: requiredOption(options, "version"),
		});
	} else if (command === "validate-previous-tag") {
		result = validatePreviousTagHistory({
			baseRoot: requiredOption(options, "base-root"),
			config: configFromOptions(options),
			previousRoot: requiredOption(options, "previous-root"),
		});
	} else if (command === "validate-history") {
		result = validateReleasedHistory({
			config: configFromOptions(options),
			releasedRoot: requiredOption(options, "released-root"),
			root: requiredOption(options, "root"),
		});
	} else if (command === "validate-pr") {
		const input = JSON.parse(readRegularFile(requiredOption(options, "input")).toString("utf8"));
		result = validateReleasePr(input, configFromOptions(options));
	} else if (command === "validate-release") {
		const input = JSON.parse(readRegularFile(requiredOption(options, "input")).toString("utf8"));
		result = validateMergedRelease({
			baseRoot: requiredOption(options, "base-root"),
			candidateRoot: requiredOption(options, "candidate-root"),
			config: configFromOptions(options),
			manifestId: requiredOption(options, "manifest-id"),
			packageName: requiredOption(options, "package-name"),
			previousRoot: requiredOption(options, "previous-root"),
			prInput: input,
		});
	} else if (command === "manifest") {
		result = createArtifactManifest({
			artifacts: requiredOption(options, "artifacts").split(","),
			config: configFromOptions(options),
			output: requiredOption(options, "output"),
			root: requiredOption(options, "root"),
		});
	} else if (command === "release-context") {
		result = writeReleaseContext({
			identity: identityFromOptions(options),
			output: requiredOption(options, "output"),
		});
	} else if (command === "verify-payload") {
		const payload = verifyReleasePayload({
			config: configFromOptions(options),
			identity: identityFromOptions(options),
			manifestId: requiredOption(options, "manifest-id"),
			root: requiredOption(options, "root"),
		});
		result = { assets: [...payload.assets.keys()].sort() };
	} else {
		throw new Error(`Unknown release-contract command: ${String(command)}`);
	}
	console.log(JSON.stringify(result));
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
	main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
