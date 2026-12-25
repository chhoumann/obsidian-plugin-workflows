import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_RELEASE_RULES,
	calculateReleasePlan,
	checkTitle,
	incrementVersion,
	parseReleasePolicy,
	repositoryLinks,
} from "./release-plan.mjs";

const tempRoots = [];

function git(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function writeSynchronizedVersion(root, packageManager, version) {
	let versions = {};
	try {
		versions = JSON.parse(await fs.readFile(path.join(root, "versions.json"), "utf8"));
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	versions[version] = "1.0.0";
	const writes = [
		fs.writeFile(
			path.join(root, "package.json"),
			`${JSON.stringify(
				{ name: "podnotes", repository: { url: "https://github.com/chhoumann/PodNotes.git" }, version },
				null,
				2,
			)}\n`,
		),
		fs.writeFile(
			path.join(root, "manifest.json"),
			`${JSON.stringify({ id: "podnotes", minAppVersion: "1.0.0", version }, null, 2)}\n`,
		),
		fs.writeFile(path.join(root, "versions.json"), `${JSON.stringify(versions, null, 2)}\n`),
	];
	if (packageManager === "npm") {
		writes.push(
			fs.writeFile(
				path.join(root, "package-lock.json"),
				`${JSON.stringify(
					{ lockfileVersion: 3, name: "podnotes", packages: { "": { name: "podnotes", version } }, version },
					null,
					2,
				)}\n`,
			),
		);
	}
	await Promise.all(writes);
}

function versionFiles(packageManager) {
	const files = ["package.json", "manifest.json", "versions.json"];
	if (packageManager === "npm") files.push("package-lock.json");
	return files;
}

async function releaseRepository(packageManager) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "opw-release-plan-"));
	tempRoots.push(root);
	git(root, ["init", "--initial-branch=master"]);
	git(root, ["config", "user.name", "PodNotes Test"]);
	git(root, ["config", "user.email", "podnotes@example.com"]);
	await writeSynchronizedVersion(root, packageManager, "2.17.3");
	git(root, ["add", ...versionFiles(packageManager)]);
	git(root, ["commit", "-m", "release(version): Release 2.17.3"]);
	git(root, ["tag", "2.17.3"]);
	return root;
}

function commit(cwd, message, date = "2024-03-04T12:00:00Z") {
	execFileSync("git", ["commit", "--allow-empty", "-m", message], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_DATE: "2024-03-04T12:00:00Z",
			GIT_COMMITTER_DATE: date,
		},
	});
}

function assertMatchObject(actual, expected) {
	for (const [key, value] of Object.entries(expected)) {
		assert.deepEqual(actual[key], value, `mismatch on ${key}`);
	}
}

afterEach(async () => {
	// git commit can leave a detached auto-gc touching .git while rm walks it;
	// retries absorb the resulting transient ENOTEMPTY.
	await Promise.all(
		tempRoots
			.splice(0)
			.map((root) => fs.rm(root, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 })),
	);
});

describe("release plan", () => {
	it("emits an explicit no-release plan", async () => {
		const root = await releaseRepository("npm");
		commit(root, "docs: clarify installation");
		commit(root, "chore: modernize tooling");
		const plan = await calculateReleasePlan({ cwd: root });
		assertMatchObject(plan, { notes: "", release: false, schemaVersion: 1 });
		assert.equal(plan.baseSha, git(root, ["rev-parse", "HEAD"]));
	});

	const bumpCases = [
		["fix: correct playback", "patch", "2.17.4"],
		["feat: add chapter navigation", "minor", "2.18.0"],
		[
			"feat: replace the public API\n\nBREAKING CHANGE: consumers must use the new API",
			"major",
			"3.0.0",
		],
		["build(deps): update Vite", "patch", "2.17.4"],
		["feat!: replace the public API", "major", "3.0.0"],
		["fix!: drop the legacy setting", "major", "3.0.0"],
		["feat(api)!: replace the public API", "major", "3.0.0"],
		["fix: replace\n\nBREAKING-CHANGE: migrate", "major", "3.0.0"],
	];
	for (const [message, type, version] of bumpCases) {
		it(`plans "${message.split("\n")[0]}" as a ${type} release`, async () => {
			const root = await releaseRepository("npm");
			commit(root, message);
			const plan = await calculateReleasePlan({ cwd: root });
			assertMatchObject(plan, {
				nextVersion: version,
				previousVersion: "2.17.3",
				release: true,
				releaseType: type,
				schemaVersion: 1,
			});
			assert.notEqual(plan.notes.trim(), "");
			assert.ok(plan.notes.includes("(2024-03-04)"));
		});
	}

	it("plans a pnpm repo with no lockfile", async () => {
		const root = await releaseRepository("pnpm");
		commit(root, "feat: add chapter navigation");
		const plan = await calculateReleasePlan({ cwd: root, packageManager: "pnpm" });
		assertMatchObject(plan, { nextVersion: "2.18.0", previousVersion: "2.17.3", release: true });
	});

	it("ignores a release commit after the latest tag", async () => {
		const root = await releaseRepository("npm");
		commit(root, "release(version): Release 2.17.3");
		assertMatchObject(await calculateReleasePlan({ cwd: root }), { release: false });
	});

	it("recomputes an expected release when its recovery tag already targets HEAD", async () => {
		const root = await releaseRepository("npm");
		commit(root, "fix: correct playback");
		await writeSynchronizedVersion(root, "npm", "2.17.4");
		git(root, ["add", ...versionFiles("npm")]);
		commit(root, "release(version): Release 2.17.4");
		git(root, ["tag", "2.17.4"]);
		assertMatchObject(await calculateReleasePlan({ cwd: root, expectedVersion: "2.17.4" }), {
			nextVersion: "2.17.4",
			previousVersion: "2.17.3",
			release: true,
		});
	});

	it("ignores an edited squash message on the release commit it recomputes", async () => {
		const root = await releaseRepository("npm");
		commit(root, "fix: correct playback");
		const planned = await calculateReleasePlan({ cwd: root });
		await writeSynchronizedVersion(root, "npm", "2.17.4");
		git(root, ["add", ...versionFiles("npm")]);
		commit(root, "feat!: ship the playback fix\n\nBREAKING CHANGE: none really");
		const merged = await calculateReleasePlan({ cwd: root, expectedVersion: "2.17.4" });
		assertMatchObject(merged, { nextVersion: "2.17.4", notes: planned.notes, releaseType: "patch" });
	});

	it("streams commit messages and tag lists larger than any fixed buffer", async () => {
		const root = await releaseRepository("npm");
		// Multi-byte text also crosses stdout chunk boundaries.
		const body = "détails ⚠ about the change\n".repeat(80000);
		assert.ok(Buffer.byteLength(body) > 2 * 1024 * 1024);
		for (const subject of ["fix: first", "feat: second", "fix: third"]) {
			execFileSync("git", ["commit", "--allow-empty", "-F", "-"], { cwd: root, input: `${subject}\n\n${body}` });
		}
		const release = git(root, ["rev-parse", "2.17.3"]);
		execFileSync("git", ["update-ref", "--stdin"], {
			cwd: root,
			input: Array.from({ length: 10000 }, (_, index) => `create refs/tags/${"x".repeat(110)}-${index} ${release}\n`).join(""),
		});
		const plan = await calculateReleasePlan({ cwd: root });
		assertMatchObject(plan, { nextVersion: "2.18.0", previousVersion: "2.17.3" });
		const subjects = [...plan.notes.matchAll(/^\* (\w+) /gm)].map(([, subject]) => subject);
		assert.deepEqual(subjects.sort(), ["first", "second", "third"]);
	});

	it("rejects an expected recovery tag that does not target HEAD", async () => {
		const root = await releaseRepository("npm");
		git(root, ["checkout", "--quiet", "-b", "stray-release"]);
		commit(root, "docs: create a divergent tag");
		git(root, ["tag", "2.17.4"]);
		git(root, ["checkout", "--quiet", "master"]);
		commit(root, "fix: correct playback");
		await assert.rejects(
			calculateReleasePlan({ cwd: root, expectedVersion: "2.17.4" }),
			/not HEAD/,
		);
	});

	it("provides deterministic fallback notes", async () => {
		const root = await releaseRepository("npm");
		commit(root, "fix: correct playback");
		const plan = await calculateReleasePlan({ cwd: root, notesGenerator: async () => "" });
		assert.equal(plan.notes, "## 2.17.4\n\nMaintenance release.\n");
	});

	it("increments stable versions and rejects unsupported release types", () => {
		assert.equal(incrementVersion("2.17.3", "patch"), "2.17.4");
		assert.equal(incrementVersion("2.17.3", "minor"), "2.18.0");
		assert.equal(incrementVersion("2.17.3", "major"), "3.0.0");
		assert.throws(() => incrementVersion("2.17.3", "prerelease"), /Unsupported/);
	});

	it("records the default release policy on a no-release plan", async () => {
		const root = await releaseRepository("npm");
		commit(root, "ci: tighten workflow permissions");
		const plan = await calculateReleasePlan({ cwd: root });
		assertMatchObject(plan, {
			release: false,
			releasePolicy: DEFAULT_RELEASE_RULES,
			schemaVersion: 1,
		});
	});

	it("releases a ci commit under a custom policy and records that policy", async () => {
		const root = await releaseRepository("npm");
		commit(root, "ci: tighten workflow permissions");
		const releaseRules = [{ type: "ci", release: "patch" }];
		const plan = await calculateReleasePlan({ cwd: root, releaseRules });
		assertMatchObject(plan, {
			nextVersion: "2.17.4",
			release: true,
			releasePolicy: releaseRules,
			releaseType: "patch",
		});
	});

	it("suppresses a release when a policy rule sets release to false", async () => {
		const root = await releaseRepository("npm");
		commit(root, "fix(deps): bump got");
		const releaseRules = [{ type: "fix", scope: "deps", release: false }];
		const plan = await calculateReleasePlan({ cwd: root, releaseRules });
		assertMatchObject(plan, { release: false, releasePolicy: releaseRules });
	});

	it("rejects invalid release rules passed to calculateReleasePlan", async () => {
		const root = await releaseRepository("npm");
		commit(root, "fix: correct playback");
		await assert.rejects(
			calculateReleasePlan({ cwd: root, releaseRules: [{ release: "patch" }] }),
			/at least one matcher field/,
		);
	});

	it("parses release policies and rejects malformed ones", () => {
		assert.deepEqual(parseReleasePolicy(""), DEFAULT_RELEASE_RULES);
		assert.deepEqual(parseReleasePolicy(undefined), DEFAULT_RELEASE_RULES);
		assert.deepEqual(parseReleasePolicy("[]"), []);
		assert.deepEqual(parseReleasePolicy('[{ "type": "ci", "release": false }]'), [
			{ type: "ci", release: false },
		]);
		assert.deepEqual(parseReleasePolicy('[{ "breaking": true, "release": "major" }]'), [
			{ breaking: true, release: "major" },
		]);
		assert.deepEqual(parseReleasePolicy('[{ "revert": true, "release": "patch" }]'), [
			{ revert: true, release: "patch" },
		]);
		// A false flag imposes no condition, so it would match every commit.
		assert.throws(
			() => parseReleasePolicy('[{ "breaking": false, "release": "major" }]'),
			/index 0 must set breaking to true/,
		);
		assert.throws(
			() => parseReleasePolicy('[{ "revert": false, "release": "patch" }]'),
			/index 0 must set revert to true/,
		);
		assert.throws(
			() => parseReleasePolicy('[{ "type": true, "release": "patch" }]'),
			/index 0 must set type to a non-empty string/,
		);
		assert.throws(() => parseReleasePolicy("not json"), /must be valid JSON/);
		assert.throws(() => parseReleasePolicy('{ "type": "ci" }'), /must be an array/);
		assert.throws(() => parseReleasePolicy('[{ "type": "ci" }]'), /index 0 must declare a release outcome/);
		assert.throws(
			() => parseReleasePolicy('[{ "type": "ci", "release": "prerelease" }]'),
			/index 0 must set release to false/,
		);
		assert.throws(
			() => parseReleasePolicy('[{ "type": 3, "release": "patch" }]'),
			/index 0 must set type to a non-empty string/,
		);
		assert.throws(
			() => parseReleasePolicy('[{ "type": "", "release": "patch" }]'),
			/index 0 must set type to a non-empty string/,
		);
		assert.throws(
			() => parseReleasePolicy('[{ "release": "patch" }]'),
			/index 0 needs at least one matcher field/,
		);
	});
});

describe("v5 release policy", () => {
	const skip = { type: "feat", release: false };
	const patch = { type: "feat", release: "patch" };
	const major = { scope: "api", release: "major" };
	const cases = [
		["empty policy keeps deps", "build(deps): bump", "", "patch"],
		["empty list drops deps", "build(deps): bump", [], false],
		["empty list keeps feat", "feat: add", [], "minor"],
		["empty list keeps perf", "perf: tune", [], "patch"],
		["uppercase fix", "FIX: retry", [], "patch"],
		["uppercase feature", "FEAT: add", [], "minor"],
		["bang alone", "feat!: replace", [], "major"],
		["bang on a hidden type", "chore!: drop Node 20", [], "major"],
		["hyphenated footer", "feat: replace\n\nBREAKING-CHANGE: migrate", [], "major"],
		["breaking footer", "fix: replace\n\nBREAKING CHANGE: migrate", [], "major"],
		["custom beats breaking", "feat: replace\n\nBREAKING CHANGE: migrate", [patch], "patch"],
		["false after patch", "feat: add", [patch, skip], false],
		["patch after false", "feat: add", [skip, patch], "patch"],
		["major short-circuits", "feat(api): add", [major, skip], "major"],
		["highest rule wins", "feat(api): add", [patch, major], "major"],
		["star misses null scope", "feat: add", [{ scope: "*", release: false }], "minor"],
		["negation misses null type", "plain", [{ type: "!ci", release: "patch" }], false],
		["star matches literal scope", "feat(*): add", [{ scope: "*", release: false }], false],
		["glob fields combine", "feat(ui): add", [
			{ type: "f*", scope: "@(ui|api)", subject: "a?d", release: "patch" },
		], "patch"],
		["glob excludes path separator", "feat(a/b): add", [{ scope: "*", release: false }], "minor"],
		["globstar includes paths", "feat(a/b): add", [{ scope: "**", release: false }], false],
		["breaking only", "docs: change\n\nBREAKING CHANGE: stop", [{ breaking: true, release: false }], false],
		["breaking rule ignores plain commits", "docs: change", [{ breaking: true, release: "major" }], false],
		["custom bang rule", "fix(api)!: drop", [{ breaking: true, scope: "api", release: "minor" }], "minor"],
		["unpaired revert", 'Revert "fix: hi"\n\nThis reverts commit abcdef0.', [], "patch"],
		["revert rule", 'Revert "fix: hi"\n\nThis reverts commit abcdef0.', [{ revert: true, release: false }], false],
	];
	for (const [label, message, policy, expected] of cases) {
		it(label, async () => {
			const root = await releaseRepository("npm");
			commit(root, message);
			const releaseRules = parseReleasePolicy(policy === "" ? "" : JSON.stringify(policy));
			const plan = await calculateReleasePlan({ cwd: root, releaseRules });
			assert.equal(plan.release && plan.releaseType, expected);
		});
	}

	it("removes paired reverts from the bump and notes, but keeps suppressed fixes in notes", async () => {
		const root = await releaseRepository("npm");
		await fs.writeFile(path.join(root, "main.js"), "feature");
		git(root, ["add", "main.js"]);
		commit(root, "feat: add");
		git(root, ["revert", "--no-edit", "HEAD"]);
		assert.equal((await calculateReleasePlan({ cwd: root })).release, false);
		commit(root, "build(deps): update");
		commit(root, "fix: retry");
		const hash = git(root, ["rev-parse", "HEAD"]);
		const plan = await calculateReleasePlan({
			cwd: root,
			releaseRules: [...DEFAULT_RELEASE_RULES, { type: "fix", release: false }],
		});
		const repo = "https://github.com/chhoumann/PodNotes";
		assert.equal(plan.notes,
			`## [2.17.4](${repo}/compare/2.17.3...2.17.4) (2024-03-04)\n\n` +
			`### Bug Fixes\n\n* retry ([${hash.slice(0, 7)}](${repo}/commit/${hash}))\n`);
	});
});

describe("Markdown bytes", () => {
	for (const url of [
		"https://github.com/chhoumann/PodNotes.git",
		"git+https://github.com/chhoumann/PodNotes",
		"git@github.com:chhoumann/PodNotes.git",
		"ssh://git@github.com:2222/chhoumann/PodNotes.git",
		"github.com:chhoumann/PodNotes.git",
		"github:chhoumann/PodNotes",
		"chhoumann/PodNotes",
	]) {
		it(`renders sorted sections, links and final LF for ${url}`, async () => {
			const root = await releaseRepository("npm");
			const file = path.join(root, "package.json");
			const pkg = JSON.parse(await fs.readFile(file));
			await fs.writeFile(file, JSON.stringify({ ...pkg, repository: url }));
			const repo = "https://github.com/chhoumann/PodNotes";
			function entry(message) {
				commit(root, message);
				const hash = git(root, ["rev-parse", "HEAD"]);
				return `([${hash.slice(0, 7)}](${repo}/commit/${hash}))`;
			}
			const fix = entry("fix(a): retry\n\nCloses #1, gh-2");
			const add = entry("feat(a): add\n\nBREAKING CHANGE: migrate");
			const play = entry("feat(z): play #42 for @alice");
			const plan = await calculateReleasePlan({ cwd: root });
			assert.equal(plan.notes, `## [3.0.0](${repo}/compare/2.17.3...3.0.0) (2024-03-04)

### ⚠ BREAKING CHANGES

* **a:** migrate

### Features

* **a:** add ${add}
* **z:** play [#42](${repo}/issues/42) for [@alice](https://github.com/alice) ${play}

### Bug Fixes

* **a:** retry ${fix}, closes [#1](${repo}/issues/1) [gh-2](${repo}/issues/2)
`);
		});
	}

	it("takes each HEAD committer's local date at prepare and merge, then replays exactly", async () => {
		const root = await releaseRepository("npm");
		commit(root, "build(deps): update", "2024-03-05T00:15:00+02:00");
		const header = "## [2.17.4](https://github.com/chhoumann/PodNotes/compare/2.17.3...2.17.4)";
		assert.equal((await calculateReleasePlan({ cwd: root })).notes, `${header} (2024-03-05)\n`);
		await writeSynchronizedVersion(root, "npm", "2.17.4");
		git(root, ["add", ...versionFiles("npm")]);
		commit(root, "release(version): Release 2.17.4", "2024-03-07T23:15:00-03:00");
		const options = { cwd: root, expectedVersion: "2.17.4" };
		const merged = await calculateReleasePlan(options);
		assert.equal(merged.notes, `${header} (2024-03-07)\n`);
		git(root, ["tag", "2.17.4"]);
		assert.deepEqual(await calculateReleasePlan(options), merged);
		assert.throws(() => execFileSync(process.execPath, [
			"scripts/release-plan.mjs", "--cwd", root, "--expected-version", "2.17.4",
			"--release-policy", "[]",
		], { stdio: "pipe" }), /Release plan version is none, expected 2.17.4/);
	});
});

describe("check-title", () => {
	const script = fileURLToPath(new URL("./release-plan.mjs", import.meta.url));
	const cli = (args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

	// Each title is checked by the PR-title gate, then squash-merged and planned:
	// the gate's verdict and the planner's bump must agree.
	const valid = [
		["feat!: replace the public API", "feat", true, "major"],
		["fix!: drop the legacy setting", "fix", true, "major"],
		["feat(api)!: replace the public API", "feat", true, "major"],
		["chore!: drop Node 20", "chore", true, "major"],
		["feat: add chapter navigation", "feat", false, "minor"],
		["feat(ui): add chapter navigation", "feat", false, "minor"],
		["fix: correct playback", "fix", false, "patch"],
		["perf: cache feeds", "perf", false, "patch"],
		["build(deps): update Vite", "build", false, "patch"],
		["chore: modernize tooling", "chore", false, false],
		["docs: clarify installation", "docs", false, false],
		["revert: undo the cache", "revert", false, false],
		["deps: bump Vite", "deps", false, false],
		["security(api)!: rotate tokens", "security", true, "major"],
	];
	for (const [title, type, breaking, release] of valid) {
		it(`accepts "${title}" and plans it as ${release || "no release"}`, async () => {
			const checked = cli(["check-title", "--title", title]);
			assert.equal(checked.status, 0, checked.stderr);
			assert.deepEqual(JSON.parse(checked.stdout), {
				breaking, release, scope: /\((.*)\)/.exec(title)?.[1] ?? null, type,
			});
			const root = await releaseRepository("npm");
			commit(root, title);
			const planned = cli(["--cwd", root]);
			assert.equal(planned.status, 0, planned.stderr);
			const plan = JSON.parse(planned.stdout);
			assert.equal(plan.release && plan.releaseType, release);
		});
	}

	const invalid = [
		["feat:add chapter navigation", "missing space"],
		["feat!:add chapter navigation", "missing space after bang"],
		["feat : add chapter navigation", "space before colon"],
		["feat(ui: add chapter navigation", "unclosed scope"],
		[": add chapter navigation", "empty type"],
		["feat: ", "empty subject"],
		["add chapter navigation", "no type"],
		["BREAKING CHANGE: replace the API", "footer as a title"],
		["feat: add\n\nBREAKING CHANGE: migrate", "multi-line title"],
		["", "empty title"],
	];
	for (const [title, label] of invalid) {
		it(`rejects a ${label} and never plans a release from it`, async () => {
			const checked = cli(["check-title", "--title", title]);
			assert.equal(checked.status, 1);
			assert.equal(checked.stdout, "");
			assert.match(checked.stderr, /^PR title is not a Conventional Commit header \(<type>\[\(scope\)\]\[!\]: <subject>\)\.\n$/);
			assert.ok(!checked.stderr.includes(title || "\0"), "the error must not echo the title");
			if (!title || title.includes("\n")) return;
			const root = await releaseRepository("npm");
			commit(root, title);
			assert.equal((await calculateReleasePlan({ cwd: root })).release, false);
		});
	}

	it("raises a squash body's BREAKING CHANGE footer above the title's bump", async () => {
		assert.equal(checkTitle("feat: replace the public API").release, "minor");
		const root = await releaseRepository("npm");
		commit(root, "feat: replace the public API\n\nBREAKING CHANGE: consumers must migrate");
		assert.equal((await calculateReleasePlan({ cwd: root })).releaseType, "major");
	});

	it("honors custom types and release policies", () => {
		const types = cli(["check-title", "--title", "deps: bump", "--types", "feat\ndeps, fix\n"]);
		assert.equal(types.status, 0, types.stderr);
		assert.equal(JSON.parse(types.stdout).release, false);
		const rejected = cli(["check-title", "--title", "docs: typo", "--types", "feat,fix"]);
		assert.match(rejected.stderr, /Allowed types: feat, fix\./);
		// The workflow passes its empty default through.
		assert.equal(cli(["check-title", "--title", "deps: bump", "--types", ""]).status, 0);
		assert.deepEqual(
			checkTitle("ci: pin actions", { releaseRules: [{ type: "ci", release: "patch" }] }).release,
			"patch",
		);
		assert.throws(() => checkTitle("feat: x", { types: [] }), /non-empty list of words/);
		assert.equal(cli(["check-title"]).stderr, "Missing --title.\n");
	});
});

describe("repository links", () => {
	for (const url of ["gitlab:chhoumann/PodNotes", "bitbucket:chhoumann/PodNotes", "PodNotes", "https://github.com/chhoumann"]) {
		it(`rejects ${url} instead of writing broken links`, () => {
			assert.throws(() => repositoryLinks(url), /Unsupported package\.json repository/);
		});
	}

	it("keeps a non-default HTTP port and drops an SSH one", () => {
		assert.deepEqual(repositoryLinks("http://git.example.test:8080/team/plugin.git"), {
			host: "http://git.example.test:8080", owner: "team", repository: "plugin",
		});
		assert.deepEqual(repositoryLinks("git@git.example.test:team/plugin.git"), {
			host: "https://git.example.test", owner: "team", repository: "plugin",
		});
	});
});
