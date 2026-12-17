import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	assertCommitSha,
	assertPluginName,
	assertPullNumber,
	assertReleaseVersion,
	createArtifactManifest,
	recoveryBranch,
	releaseBranch,
	releaseBranchVersion,
	releaseCommitMessage,
	releasePrMarker,
	releasePrMarkerBases,
	releaseTitle,
	verifyReleasePayload,
	writeReleaseContext,
	materializeVersionFiles,
	resolveReleaseConfig,
	validateCurrentVersionFiles,
	validateMergedRelease,
	validatePreviousTagHistory,
	validateReleasedHistory,
	validateReleasePr,
	validateVersionFiles,
} from "./release-contract.mjs";

const npmConfig = resolveReleaseConfig({ packageManager: "npm" });
const pnpmConfig = resolveReleaseConfig({ packageManager: "pnpm", assets: ["main.js", "manifest.json", "styles.css"] });
const tempRoots = [];
const BASE_SHA = "a".repeat(40);

async function makeTempRoot(name) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), `opw-${name}-`));
	tempRoots.push(root);
	return root;
}

async function writeJson(filePath, value) {
	await fs.writeFile(filePath, `${JSON.stringify(value, null, "\t")}\n`);
}

async function writeVersionFixture(root, config, version = "2.17.3") {
	await fs.mkdir(root, { recursive: true });
	await writeJson(path.join(root, "package.json"), {
		name: "podnotes",
		scripts: { test: "vitest" },
		version,
	});
	if (config.lockfile) {
		await writeJson(path.join(root, config.lockfile), {
			lockfileVersion: 3,
			name: "podnotes",
			packages: { "": { name: "podnotes", version } },
			version,
		});
	}
	await writeJson(path.join(root, "manifest.json"), {
		id: "podnotes",
		minAppVersion: "1.0.0",
		version,
	});
	await writeJson(path.join(root, "versions.json"), { [version]: "1.0.0" });
}

afterEach(async () => {
	await Promise.all(
		tempRoots
			.splice(0)
			.map((root) => fs.rm(root, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 })),
	);
});

describe("release config", () => {
	it("derives four files for npm and three for pnpm", () => {
		assert.deepEqual(resolveReleaseConfig({ packageManager: "npm" }).files, [
			"package.json",
			"package-lock.json",
			"manifest.json",
			"versions.json",
		]);
		assert.deepEqual(resolveReleaseConfig({ packageManager: "pnpm" }).files, [
			"package.json",
			"manifest.json",
			"versions.json",
		]);
	});

	it("rejects unknown managers and invalid asset lists", () => {
		assert.throws(() => resolveReleaseConfig({ packageManager: "yarn" }), /Unsupported package manager/);
		assert.throws(() => resolveReleaseConfig({ assets: ["main.js"] }), /must include main.js and manifest.json/);
		assert.throws(
			() => resolveReleaseConfig({ assets: ["main.js", "manifest.json", "manifest.json"] }),
			/distinct/,
		);
	});
});

for (const config of [npmConfig, pnpmConfig]) {
	describe(`release version contract (${config.packageManager})`, () => {
		it("validates synchronized current version metadata", async () => {
			const root = await makeTempRoot("release-current");
			await writeVersionFixture(root, config);
			assert.deepEqual(validateCurrentVersionFiles(root, config), {
				minAppVersion: "1.0.0",
				version: "2.17.3",
			});

			await writeJson(path.join(root, "versions.json"), { "2.17.2": "0.9.0" });
			assert.throws(() => validateCurrentVersionFiles(root, config), /does not record/);
		});

		it("materializes and validates exactly synchronized version files", async () => {
			const root = await makeTempRoot("release-source");
			const out = await makeTempRoot("release-output");
			await writeVersionFixture(root, config);

			const metadata = materializeVersionFiles({ baseSha: BASE_SHA, config, out, root, version: "2.17.4" });
			assert.equal(metadata.baseSha, BASE_SHA);
			assert.equal(metadata.schemaVersion, 1);
			assert.equal(metadata.version, "2.17.4");
			assert.equal(metadata.files.length, config.files.length);
			assert.ok(metadata.files.every((file) => file.sha256.length === 64 && file.size > 0));
			assert.deepEqual(validateVersionFiles({ baseRoot: root, candidateRoot: out, config, version: "2.17.4" }), {
				version: "2.17.4",
			});

			const packageJson = JSON.parse(await fs.readFile(path.join(out, "package.json"), "utf8"));
			const manifest = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8"));
			const versions = JSON.parse(await fs.readFile(path.join(out, "versions.json"), "utf8"));
			assert.equal(packageJson.version, "2.17.4");
			assert.equal(manifest.version, "2.17.4");
			assert.equal(versions["2.17.4"], "1.0.0");
			if (config.lockfile) {
				const lock = JSON.parse(await fs.readFile(path.join(out, config.lockfile), "utf8"));
				assert.equal(lock.version, "2.17.4");
				assert.equal(lock.packages[""].version, "2.17.4");
			} else {
				await assert.rejects(fs.access(path.join(out, "pnpm-lock.yaml")));
			}
		});

		it("rejects output reuse and an existing version entry", async () => {
			const root = await makeTempRoot("release-existing");
			const out = await makeTempRoot("release-nonempty");
			await writeVersionFixture(root, config);
			await fs.writeFile(path.join(out, "unexpected"), "x");
			assert.throws(
				() => materializeVersionFiles({ baseSha: BASE_SHA, config, out, root, version: "2.17.4" }),
				/must be empty/,
			);

			const versions = JSON.parse(await fs.readFile(path.join(root, "versions.json"), "utf8"));
			versions["2.17.4"] = "1.0.0";
			await writeJson(path.join(root, "versions.json"), versions);
			const cleanOut = await makeTempRoot("release-clean");
			assert.throws(
				() => materializeVersionFiles({ baseSha: BASE_SHA, config, out: cleanOut, root, version: "2.17.4" }),
				/already contains/,
			);
		});

		it("rejects a symlinked version output directory", async () => {
			const root = await makeTempRoot("release-symlink-source");
			const target = await makeTempRoot("release-symlink-target");
			const parent = await makeTempRoot("release-symlink-parent");
			const output = path.join(parent, "linked-output");
			await writeVersionFixture(root, config);
			await fs.symlink(target, output);
			assert.throws(
				() => materializeVersionFiles({ baseSha: BASE_SHA, config, out: output, root, version: "2.17.4" }),
				/real directory/,
			);
		});

		it("rejects downgrades and unsynchronized version history", async () => {
			const root = await makeTempRoot("release-history");
			await writeVersionFixture(root, config);
			const downgradeOut = await makeTempRoot("release-downgrade");
			assert.throws(
				() => materializeVersionFiles({ baseSha: BASE_SHA, config, out: downgradeOut, root, version: "2.17.2" }),
				/must be newer/,
			);

			await writeJson(path.join(root, "versions.json"), { "2.17.3": "2.0.0" });
			const historyOut = await makeTempRoot("release-bad-history");
			assert.throws(
				() => materializeVersionFiles({ baseSha: BASE_SHA, config, out: historyOut, root, version: "2.17.4" }),
				/must increase/,
			);
		});

		it("rejects extra versions.json mutations", async () => {
			const root = await makeTempRoot("release-version-base");
			const out = await makeTempRoot("release-version-candidate");
			await writeVersionFixture(root, config);
			materializeVersionFiles({ baseSha: BASE_SHA, config, out, root, version: "2.17.4" });
			const versions = JSON.parse(await fs.readFile(path.join(out, "versions.json"), "utf8"));
			versions["1.0.0"] = "0.1.0";
			await writeJson(path.join(out, "versions.json"), versions);
			assert.throws(
				() => validateVersionFiles({ baseRoot: root, candidateRoot: out, config, version: "2.17.4" }),
				/versions.json changed outside/,
			);
		});
	});
}

describe("release version contract (npm-only mutations)", () => {
	const cases = [
		{
			file: "package.json",
			mutate: (value) => {
				value.scripts = { test: "malicious-command" };
			},
			error: /package.json changed outside/,
		},
		{
			file: "package-lock.json",
			mutate: (value) => {
				value.lockfileVersion = 2;
			},
			error: /package-lock.json changed outside/,
		},
		{
			file: "manifest.json",
			mutate: (value) => {
				value.name = "Impostor";
			},
			error: /manifest.json changed outside/,
		},
	];
	for (const { error, file, mutate } of cases) {
		it(`rejects non-version changes in ${file}`, async () => {
			const root = await makeTempRoot("release-base");
			const out = await makeTempRoot("release-candidate");
			await writeVersionFixture(root, npmConfig);
			materializeVersionFiles({ baseSha: BASE_SHA, config: npmConfig, out, root, version: "2.17.4" });
			const value = JSON.parse(await fs.readFile(path.join(out, file), "utf8"));
			mutate(value);
			await writeJson(path.join(out, file), value);
			assert.throws(
				() => validateVersionFiles({ baseRoot: root, candidateRoot: out, config: npmConfig, version: "2.17.4" }),
				error,
			);
		});
	}
});

describe("minAppVersion floor", () => {
	it("rejects a candidate minAppVersion below the base", async () => {
		const root = await makeTempRoot("floor-base");
		const out = await makeTempRoot("floor-candidate");
		await writeVersionFixture(root, npmConfig);
		materializeVersionFiles({ baseSha: BASE_SHA, config: npmConfig, out, root, version: "2.17.4" });
		const manifest = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8"));
		manifest.minAppVersion = "0.9.0";
		await writeJson(path.join(out, "manifest.json"), manifest);
		assert.throws(
			() => validateVersionFiles({ baseRoot: root, candidateRoot: out, config: npmConfig, version: "2.17.4" }),
			/must not be lower than base/,
		);
	});

	it("rejects a non-semver minAppVersion", async () => {
		const root = await makeTempRoot("floor-shape-base");
		const out = await makeTempRoot("floor-shape-candidate");
		await writeVersionFixture(root, npmConfig);
		materializeVersionFiles({ baseSha: BASE_SHA, config: npmConfig, out, root, version: "2.17.4" });
		const manifest = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8"));
		manifest.minAppVersion = "1.0";
		await writeJson(path.join(out, "manifest.json"), manifest);
		assert.throws(
			() => validateVersionFiles({ baseRoot: root, candidateRoot: out, config: npmConfig, version: "2.17.4" }),
			/stable semantic version/,
		);
	});
});

describe("pending minAppVersion floor", () => {
	async function writePendingFixture(root) {
		await writeVersionFixture(root, npmConfig);
		const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
		manifest.minAppVersion = "1.1.0";
		await writeJson(path.join(root, "manifest.json"), manifest);
	}

	it("accepts a manifest floor raised ahead of the next release", async () => {
		const root = await makeTempRoot("pending-current");
		await writePendingFixture(root);
		assert.deepEqual(validateCurrentVersionFiles(root, npmConfig), {
			minAppVersion: "1.1.0",
			version: "2.17.3",
		});
	});

	it("materializes the pending floor into the new release entry", async () => {
		const root = await makeTempRoot("pending-source");
		const out = await makeTempRoot("pending-output");
		await writePendingFixture(root);
		materializeVersionFiles({ baseSha: BASE_SHA, config: npmConfig, out, root, version: "2.17.4" });
		const versions = JSON.parse(await fs.readFile(path.join(out, "versions.json"), "utf8"));
		assert.equal(versions["2.17.4"], "1.1.0");
		assert.equal(versions["2.17.3"], "1.0.0");
		assert.deepEqual(
			validateVersionFiles({ baseRoot: root, candidateRoot: out, config: npmConfig, version: "2.17.4" }),
			{ version: "2.17.4" },
		);
	});

	it("rejects a manifest floor below the released record", async () => {
		const root = await makeTempRoot("pending-lowered");
		await writeVersionFixture(root, npmConfig);
		const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
		manifest.minAppVersion = "0.9.0";
		await writeJson(path.join(root, "manifest.json"), manifest);
		assert.throws(() => validateCurrentVersionFiles(root, npmConfig), /must increase/);
		const out = await makeTempRoot("pending-lowered-out");
		assert.throws(
			() => materializeVersionFiles({ baseSha: BASE_SHA, config: npmConfig, out, root, version: "2.17.4" }),
			/must increase/,
		);
	});
});

describe("previous tag history", () => {
	async function writeTagFixture(root, { minAppVersion = "1.0.0", versions } = {}) {
		await fs.mkdir(root, { recursive: true });
		await writeJson(path.join(root, "manifest.json"), {
			id: "podnotes",
			minAppVersion,
			version: "2.17.3",
		});
		await writeJson(path.join(root, "versions.json"), versions ?? { "2.17.3": minAppVersion });
	}

	it("accepts an unchanged history and a non-decreasing floor", async () => {
		const previous = await makeTempRoot("prev-ok");
		const base = await makeTempRoot("base-ok");
		await writeTagFixture(previous, { minAppVersion: "1.0.0" });
		await writeTagFixture(base, { minAppVersion: "1.0.0" });
		assert.deepEqual(
			validatePreviousTagHistory({ previousRoot: previous, baseRoot: base, config: npmConfig }),
			{ baseMinAppVersion: "1.0.0", previousMinAppVersion: "1.0.0" },
		);
	});

	it("rejects a base minAppVersion below the previous tag", async () => {
		const previous = await makeTempRoot("prev-floor");
		const base = await makeTempRoot("base-floor");
		await writeTagFixture(previous, { minAppVersion: "1.5.0", versions: { "2.17.3": "1.0.0" } });
		await writeTagFixture(base, { minAppVersion: "1.4.0", versions: { "2.17.3": "1.0.0" } });
		assert.throws(
			() => validatePreviousTagHistory({ previousRoot: previous, baseRoot: base, config: npmConfig }),
			/must not be lower than previous release/,
		);
	});

	it("rejects rewritten version history", async () => {
		const previous = await makeTempRoot("prev-history");
		const base = await makeTempRoot("base-history");
		await writeTagFixture(previous, { versions: { "2.17.3": "1.0.0" } });
		await writeTagFixture(base, { versions: { "2.17.3": "1.0.0", "2.16.0": "0.9.0" } });
		assert.throws(
			() => validatePreviousTagHistory({ previousRoot: previous, baseRoot: base, config: npmConfig }),
			/history diverges from the previous release tag/,
		);
	});
});

describe("released history in CI", () => {
	// notetweet_obsidian at its 0.7.2 release tag (9d50890). PR #112 raised
	// manifest.minAppVersion to 1.13.4 and also rewrote the released 0.7.2 entry,
	// which only failed at release time.
	const notetweetTag = fileURLToPath(new URL("./fixtures/notetweet-0.7.2/", import.meta.url));

	async function readFixture(name) {
		return JSON.parse(await fs.readFile(path.join(notetweetTag, name), "utf8"));
	}

	async function writeCommit(name, { manifest = {}, versions = {} } = {}) {
		const root = await makeTempRoot(name);
		await writeJson(path.join(root, "manifest.json"), { ...(await readFixture("manifest.json")), ...manifest });
		await writeJson(path.join(root, "versions.json"), { ...(await readFixture("versions.json")), ...versions });
		return root;
	}

	const validate = (root) =>
		validateReleasedHistory({ config: pnpmConfig, releasedRoot: notetweetTag, root });

	it("rejects notetweet #112 rewriting the released 0.7.2 entry", async () => {
		const root = await writeCommit("notetweet-112", {
			manifest: { minAppVersion: "1.13.4" },
			versions: { "0.7.2": "1.13.4" },
		});
		assert.throws(
			() => validate(root),
			{ message: 'versions.json history diverges from the previous release tag: 0.7.2 is "1.13.4", released "1.13.0".' },
		);
	});

	it("accepts a minAppVersion raise that leaves versions.json alone", async () => {
		const root = await writeCommit("floor-raise", { manifest: { minAppVersion: "1.13.4" } });
		assert.deepEqual(validate(root), { baseMinAppVersion: "1.13.4", previousMinAppVersion: "1.13.0" });
	});

	it("accepts the release commit that records the raised floor", async () => {
		const root = await writeCommit("release-0.8.0", {
			manifest: { minAppVersion: "1.13.4", version: "0.8.0" },
			versions: { "0.8.0": "1.13.4" },
		});
		assert.deepEqual(validate(root), { baseMinAppVersion: "1.13.4", previousMinAppVersion: "1.13.0" });
	});

	it("rejects a release commit that also rewrites an older entry", async () => {
		const root = await writeCommit("release-and-rewrite", {
			manifest: { minAppVersion: "1.13.4", version: "0.8.0" },
			versions: { "0.7.2": "1.13.4", "0.8.0": "1.13.4" },
		});
		assert.throws(() => validate(root), /0\.7\.2 is "1\.13\.4", released "1\.13\.0"/);
	});

	it("rejects an entry for an unreleased version other than the manifest's", async () => {
		const root = await writeCommit("stray-entry", { versions: { "0.8.0": "1.13.0" } });
		assert.throws(() => validate(root), /0\.8\.0 is "1\.13\.0", released absent/);
	});

	it("rejects a deleted released entry", async () => {
		const root = await writeCommit("deleted-entry");
		const versions = await readFixture("versions.json");
		delete versions["0.3.3"];
		await writeJson(path.join(root, "versions.json"), versions);
		assert.throws(() => validate(root), /0\.3\.3 is absent, released "0\.9\.12"/);
	});

	it("rejects a manifest floor below the released one", async () => {
		const root = await writeCommit("lowered-floor", { manifest: { minAppVersion: "1.12.0" } });
		assert.throws(() => validate(root), /must not be lower than previous release 1\.13\.0/);
	});
});

describe("release version helpers", () => {
	it("accepts stable semantic versions only", () => {
		assert.equal(assertReleaseVersion("2.17.4"), "2.17.4");
		for (const value of ["v2.17.4", "2.17", "02.17.4", "2.17.4-beta.1", "../2.17.4"]) {
			assert.throws(() => assertReleaseVersion(value), /Invalid release version/);
		}
	});
});

describe("release PR provenance", () => {
	const validInput = {
		baseRef: "master",
		branch: "release/2.17.4",
		changedFiles: ["versions.json", "package.json", "manifest.json", "package-lock.json"],
		headRepository: "chhoumann/PodNotes",
		repository: "chhoumann/PodNotes",
		title: "release(version): Release 2.17.4",
		version: "2.17.4",
	};

	it("accepts an exact same-repository release PR", () => {
		assert.deepEqual(validateReleasePr(validInput, npmConfig), { version: "2.17.4" });
	});

	it("honours a non-default branch name", () => {
		assert.deepEqual(
			validateReleasePr({ ...validInput, baseRef: "main", defaultBranch: "main" }, npmConfig),
			{ version: "2.17.4" },
		);
	});

	const rejects = [
		[{ ...validInput, branch: "feature/release" }, /branch\/version/],
		[{ ...validInput, title: "Release 2.17.4" }, /title\/version/],
		[{ ...validInput, headRepository: "fork/PodNotes" }, /this repository/],
		[{ ...validInput, changedFiles: [...validInput.changedFiles, "src/main.ts"] }, /exactly/],
	];
	for (const [input, error] of rejects) {
		it(`rejects invalid release PR provenance (${error.source})`, () => {
			assert.throws(() => validateReleasePr(input, npmConfig), error);
		});
	}
});

describe("merged release validation", () => {
	function mergedPrInput(config, version = "2.17.4") {
		return {
			baseRef: "master",
			branch: `release/${version}`,
			changedFiles: [...config.files],
			headRepository: "chhoumann/PodNotes",
			repository: "chhoumann/PodNotes",
			title: `release(version): Release ${version}`,
			version,
		};
	}

	async function makeMergedFixture(config) {
		const baseRoot = await makeTempRoot("merged-base");
		const candidateRoot = await makeTempRoot("merged-candidate");
		const previousRoot = await makeTempRoot("merged-previous");
		await writeVersionFixture(baseRoot, config);
		await writeVersionFixture(previousRoot, config);
		materializeVersionFiles({ baseSha: BASE_SHA, config, out: candidateRoot, root: baseRoot, version: "2.17.4" });
		return {
			baseRoot,
			candidateRoot,
			config,
			manifestId: "podnotes",
			packageName: "podnotes",
			previousRoot,
			prInput: mergedPrInput(config),
		};
	}

	for (const config of [npmConfig, pnpmConfig]) {
		it(`accepts a valid merged release (${config.packageManager})`, async () => {
			const options = await makeMergedFixture(config);
			assert.deepEqual(validateMergedRelease(options), { baseVersion: "2.17.3", version: "2.17.4" });
		});
	}

	it("rejects a base package.json name mismatch", async () => {
		const options = await makeMergedFixture(npmConfig);
		assert.throws(
			() => validateMergedRelease({ ...options, packageName: "other-plugin" }),
			/Base package.json name must be other-plugin/,
		);
	});

	it("rejects a previous tag manifest id mismatch", async () => {
		const options = await makeMergedFixture(npmConfig);
		const manifest = JSON.parse(await fs.readFile(path.join(options.previousRoot, "manifest.json"), "utf8"));
		manifest.id = "someone-else";
		await writeJson(path.join(options.previousRoot, "manifest.json"), manifest);
		assert.throws(
			() => validateMergedRelease(options),
			/Previous tag manifest.json id must be podnotes/,
		);
	});

	it("rejects a previous tag whose version differs from base", async () => {
		const options = await makeMergedFixture(npmConfig);
		await writeVersionFixture(options.previousRoot, npmConfig, "2.17.2");
		assert.throws(
			() => validateMergedRelease(options),
			/Previous tag version 2.17.2 does not match base 2.17.3/,
		);
	});

	it("rejects a previous tag whose recorded floor differs from its manifest", async () => {
		const options = await makeMergedFixture(npmConfig);
		await writeJson(path.join(options.previousRoot, "versions.json"), { "2.17.3": "0.9.0" });
		assert.throws(
			() => validateMergedRelease(options),
			/Previous tag versions.json does not match its manifest minAppVersion/,
		);
	});

	it("rejects version history diverging between previous tag and base", async () => {
		const options = await makeMergedFixture(npmConfig);
		await writeJson(path.join(options.previousRoot, "versions.json"), {
			"2.16.0": "0.9.0",
			"2.17.3": "1.0.0",
		});
		assert.throws(
			() => validateMergedRelease(options),
			/history diverges from the previous release tag/,
		);
	});

	it("rejects tampered release PR provenance", async () => {
		const options = await makeMergedFixture(npmConfig);
		assert.throws(
			() => validateMergedRelease({ ...options, prInput: { ...options.prInput, title: "Release 2.17.4" } }),
			/title\/version/,
		);
		assert.throws(
			() =>
				validateMergedRelease({
					...options,
					prInput: {
						...options.prInput,
						changedFiles: [...options.prInput.changedFiles, "src/main.ts"],
					},
				}),
			/exactly/,
		);
	});

	it("accepts a base carrying a pending minAppVersion raise", async () => {
		const baseRoot = await makeTempRoot("merged-pending-base");
		const candidateRoot = await makeTempRoot("merged-pending-candidate");
		const previousRoot = await makeTempRoot("merged-pending-previous");
		await writeVersionFixture(baseRoot, npmConfig);
		await writeVersionFixture(previousRoot, npmConfig);
		const manifest = JSON.parse(await fs.readFile(path.join(baseRoot, "manifest.json"), "utf8"));
		manifest.minAppVersion = "1.1.0";
		await writeJson(path.join(baseRoot, "manifest.json"), manifest);
		materializeVersionFiles({
			baseSha: BASE_SHA,
			config: npmConfig,
			out: candidateRoot,
			root: baseRoot,
			version: "2.17.4",
		});
		const candidateVersions = JSON.parse(
			await fs.readFile(path.join(candidateRoot, "versions.json"), "utf8"),
		);
		assert.equal(candidateVersions["2.17.4"], "1.1.0");
		assert.deepEqual(
			validateMergedRelease({
				baseRoot,
				candidateRoot,
				config: npmConfig,
				manifestId: "podnotes",
				packageName: "podnotes",
				previousRoot,
				prInput: mergedPrInput(npmConfig),
			}),
			{ baseVersion: "2.17.3", version: "2.17.4" },
		);
	});
});

describe("release artifact manifest", () => {
	it("hashes exactly the declared regular release assets", async () => {
		const root = await makeTempRoot("release-assets");
		await fs.writeFile(path.join(root, "main.js"), "bundle");
		await fs.writeFile(path.join(root, "manifest.json"), "manifest");
		await fs.writeFile(path.join(root, "styles.css"), "styles");
		const output = path.join(root, "metadata.json");
		const manifest = createArtifactManifest({
			artifacts: ["main.js", "manifest.json", "styles.css"],
			config: pnpmConfig,
			output,
			root,
		});
		assert.equal(manifest.artifacts.length, 3);
		assert.deepEqual(JSON.parse(await fs.readFile(output, "utf8")), manifest);
	});

	it("rejects extra assets and symlinks", async () => {
		const root = await makeTempRoot("release-unsafe-assets");
		await fs.writeFile(path.join(root, "real-main.js"), "bundle");
		await fs.symlink(path.join(root, "real-main.js"), path.join(root, "main.js"));
		await fs.writeFile(path.join(root, "manifest.json"), "manifest");
		assert.throws(
			() => createArtifactManifest({ artifacts: ["main.js", "manifest.json"], config: npmConfig, root }),
			/regular file/,
		);
		assert.throws(
			() =>
				createArtifactManifest({
					artifacts: ["main.js", "manifest.json", "extra.js"],
					config: npmConfig,
					root,
				}),
			/exactly/,
		);
	});
});

describe("release identity", () => {
	it("derives every name and marker from the version", () => {
		const base = "b".repeat(40);
		assert.equal(releaseTitle("1.2.3"), "release(version): Release 1.2.3");
		assert.equal(releaseBranch("1.2.3"), "release/1.2.3");
		assert.equal(recoveryBranch("1.2.3"), "release-run/1.2.3");
		assert.equal(
			releaseCommitMessage("podnotes", "1.2.3", base),
			`release(version): Release 1.2.3\n\npodnotes-release-commit schema=1 version=1.2.3 base=${base}`,
		);
		const marker = releasePrMarker("podnotes", "1.2.3", base);
		assert.equal(marker, `<!-- podnotes-release-pr schema=1 version=1.2.3 base=${base} -->`);
		assert.deepEqual(releasePrMarkerBases("podnotes", "1.2.3", `notes\n${marker}`), [base]);
		// The dots are literal, and other plugins and versions do not count.
		assert.deepEqual(releasePrMarkerBases("podnotes", "1.2.3", marker.replace("1.2.3", "1x2x3")), []);
		assert.deepEqual(releasePrMarkerBases("notetweet", "1.2.3", marker), []);
	});

	it("parses only stable versions out of release branches", () => {
		assert.equal(releaseBranchVersion("release/1.2.3"), "1.2.3");
		for (const ref of ["release/1.2", "release/01.2.3", "release/1.2.3-beta.1", "release-run/1.2.3", "feature/release/1.2.3"]) {
			assert.equal(releaseBranchVersion(ref), null, ref);
		}
	});

	it("rejects malformed SHAs, plugin names and PR numbers", () => {
		assert.throws(() => assertCommitSha("A".repeat(40), "Base SHA"), /Base SHA must be a full lowercase commit SHA/);
		assert.throws(() => assertCommitSha("a".repeat(39), "Base SHA"), /full lowercase commit SHA/);
		assert.throws(() => assertPluginName("Pod Notes"), /plugin-name must match/);
		for (const value of ["0", "-1", "1.5", "07", "9007199254740993", ""]) {
			assert.throws(() => assertPullNumber(value, "PR"), /PR must be a positive PR number/, value);
		}
		assert.equal(assertPullNumber(12, "PR"), 12);
	});
});

describe("release payload", () => {
	const identity = {
		baseSha: "b".repeat(40), prNumber: 7, releaseSha: "c".repeat(40), repository: "chhoumann/podnotes", version: "2.17.4",
	};

	async function payload() {
		const root = await makeTempRoot("payload");
		await fs.writeFile(path.join(root, "main.js"), "bundle");
		await fs.writeFile(path.join(root, "manifest.json"), JSON.stringify({ id: "podnotes", version: "2.17.4" }));
		createArtifactManifest({
			artifacts: ["main.js", "manifest.json"], config: npmConfig, output: path.join(root, "release-assets.json"), root,
		});
		writeReleaseContext({ identity, output: path.join(root, "release-context.json") });
		await fs.writeFile(path.join(root, "release-notes.md"), "## 2.17.4\n");
		return root;
	}
	const verify = (root, overrides = {}) =>
		verifyReleasePayload({ config: npmConfig, identity, manifestId: "podnotes", root, ...overrides });

	it("returns the verified assets and notes", async () => {
		const result = verify(await payload());
		assert.deepEqual([...result.assets.keys()], ["main.js", "manifest.json"]);
		assert.equal(result.assets.get("main.js").contents.toString(), "bundle");
		assert.equal(result.notes, "## 2.17.4\n");
	});

	const tampered = [
		["an extra file", (root) => fs.writeFile(path.join(root, "extra.js"), "x"), /unexpected or missing files/],
		["a missing asset", (root) => fs.rm(path.join(root, "main.js")), /unexpected or missing files/],
		["changed asset bytes", (root) => fs.writeFile(path.join(root, "main.js"), "evil"), /does not match its manifest: main\.js/],
		["a symlinked asset", async (root) => {
			const outside = path.join(await makeTempRoot("outside"), "main.js");
			await fs.rename(path.join(root, "main.js"), outside);
			await fs.symlink(outside, path.join(root, "main.js"));
		}, /Release input must be a regular file/],
		["empty notes", (root) => fs.writeFile(path.join(root, "release-notes.md"), " \n"), /Release notes are empty/],
		["another release's context", async (root) => {
			const file = path.join(root, "release-context.json");
			await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, "utf8")), prNumber: 8 }));
		}, /Release context does not match/],
	];
	for (const [label, mutate, error] of tampered) {
		it(`rejects ${label}`, async () => {
			const root = await payload();
			await mutate(root);
			assert.throws(() => verify(root), error);
		});
	}

	it("rejects a manifest for another plugin or version", async () => {
		const root = await payload();
		assert.throws(() => verify(root, { manifestId: "notetweet" }), /Plugin manifest identity does not match/);
		assert.throws(() => verify(root, { identity: { ...identity, version: "2.17.5" } }), /Release context does not match/);
	});

	it("refuses to write a context for a malformed identity", async () => {
		const root = await makeTempRoot("context");
		for (const bad of [{ prNumber: 0 }, { releaseSha: "HEAD" }, { repository: "podnotes" }, { version: "v2.17.4" }]) {
			assert.throws(() => writeReleaseContext({ identity: { ...identity, ...bad }, output: path.join(root, "c.json") }));
		}
		await assert.rejects(fs.access(path.join(root, "c.json")));
	});
});
