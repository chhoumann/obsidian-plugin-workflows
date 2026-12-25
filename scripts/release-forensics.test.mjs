import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	releaseCommitMessage,
	releasePrMarker,
	releaseTitle,
	resolveReleaseConfig,
	validateMergedRelease,
} from "./release-contract.mjs";
import { dispatchRelease, resolveRelease, validateRelease } from "./release-forensics.mjs";
import { clock } from "./release-github.mjs";
import { FakeGitHub, OWNER, REPO, sha } from "./test-support/fake-github.mjs";

const PLUGIN = "notetweet";
const APP = "notetweet-release-bot";
const BOT = `${APP}[bot]`;
const VERSION = "1.1.0";
const PR = 7;
const INPUTS = { pluginName: PLUGIN, defaultBranch: "master", packageManager: "npm", botAppSlug: APP, mergerLogin: "" };
const FILES = resolveReleaseConfig({ packageManager: "npm" }).files;

const sleeps = [];
const realSleep = clock.sleep;
const tempDirs = [];
beforeEach(() => {
	sleeps.length = 0;
	clock.sleep = async (ms) => {
		sleeps.push(ms);
	};
});
afterEach(() => {
	clock.sleep = realSleep;
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opw-forensics-"));
	tempDirs.push(dir);
	return dir;
}

/** @param {string} version @param {Record<string, string>} history */
function versionFiles(version, history) {
	const json = (value) => `${JSON.stringify(value, null, "\t")}\n`;
	return {
		"package.json": json({ name: PLUGIN, version }),
		"package-lock.json": json({ lockfileVersion: 3, name: PLUGIN, packages: { "": { name: PLUGIN, version } }, version }),
		"manifest.json": json({ id: PLUGIN, minAppVersion: "1.4.0", version }),
		"versions.json": json(history),
	};
}

/** A merged standing release PR for 1.1.0 over a tagged 1.0.0, as GitHub records it. */
function mergedRelease() {
	const gh = new FakeGitHub();
	const previous = gh.commit("release(version): Release 1.0.0", []);
	const base = gh.commit("feat: add threads", [previous]);
	const head = gh.commit(releaseCommitMessage(PLUGIN, VERSION, base), [base], "release-tree");
	const merge = gh.commit(`${releaseTitle(VERSION)} (#${PR})\n\nSquashed.`, [base], "release-tree");
	gh.refs.set("tags/1.0.0", { type: "commit", sha: previous });
	gh.refs.set("heads/master", { type: "commit", sha: merge });
	const released = versionFiles("1.0.0", { "1.0.0": "1.4.0" });
	const next = versionFiles(VERSION, { "1.0.0": "1.4.0", [VERSION]: "1.4.0" });
	for (const [commit, files] of [[previous, released], [base, released], [merge, next]]) {
		for (const [name, text] of Object.entries(files)) gh.contents.set(`${commit}:${name}`, text);
	}
	gh.pulls.set(PR, {
		number: PR,
		state: "closed",
		merged: true,
		merged_at: "2026-12-17T10:00:00Z",
		merge_commit_sha: merge,
		user: { login: BOT },
		merged_by: { login: OWNER },
		base: { ref: "master" },
		head: { ref: `release/${VERSION}`, sha: head, repo: { full_name: `${OWNER}/${REPO}` } },
		title: releaseTitle(VERSION),
		body: `Notes.\n\n${releasePrMarker(PLUGIN, VERSION, base)}`,
	});
	gh.pullFiles.set(PR, [...FILES]);
	return { gh, base, head, merge, previous, pull: gh.pulls.get(PR) };
}

const mergeEvent = (merge) => ({ name: "pull_request_target", ref: "refs/heads/master", sha: merge });

async function validate(fx, { event = mergeEvent(fx.merge), inputs = {} } = {}) {
	const dir = tempDir();
	const result = await validateRelease({
		github: fx.gh, repo: fx.gh.repo, core: fx.gh.core,
		inputs: { ...INPUTS, prNumber: String(PR), ...inputs }, event, tempDir: dir,
	});
	return { dir, result };
}

describe("validateRelease", () => {
	it("hands the contract exactly the files and PR shape it needs, and they pass it", async () => {
		const fx = mergedRelease();
		const { dir, result } = await validate(fx);
		assert.deepEqual(result, { baseSha: fx.base, releaseSha: fx.merge, version: VERSION });
		assert.deepEqual(fx.gh.outputs, { version: VERSION, "release-sha": fx.merge, "pr-number": String(PR) });
		assert.deepEqual(fx.gh.writes(), [], "validation must not write");
		const prInput = JSON.parse(fs.readFileSync(path.join(dir, "release-pr.json"), "utf8"));
		assert.deepEqual(prInput.changedFiles, [...FILES].sort());
		// The workflow's next step runs this exact contract on these outputs.
		assert.deepEqual(
			validateMergedRelease({
				baseRoot: path.join(dir, "release-base"),
				candidateRoot: path.join(dir, "release-candidate"),
				config: resolveReleaseConfig({ packageManager: "npm" }),
				manifestId: PLUGIN,
				packageName: PLUGIN,
				previousRoot: path.join(dir, "release-previous"),
				prInput,
			}),
			{ baseVersion: "1.0.0", version: VERSION },
		);
	});

	it("accepts a workflow_dispatch recovery from the current default-branch head", async () => {
		const fx = mergedRelease();
		const later = fx.gh.commit("fix: after the release", [fx.merge]);
		fx.gh.refs.set("heads/master", { type: "commit", sha: later });
		await validate(fx, { event: { name: "workflow_dispatch", ref: "refs/heads/master", sha: later } });
		await assert.rejects(
			validate(fx, { event: { name: "push", ref: "refs/heads/master", sha: later } }),
			/Release run must come from refs\/heads\/master at .*, or from a workflow_dispatch from the current master head/,
		);
	});

	it("accepts an edited PR title and squash subject over the validated tree", async () => {
		const fx = mergedRelease();
		fx.pull.title = "Ship threads";
		fx.gh.commits.get(fx.merge).message = "feat!: ship threads";
		const { result } = await validate(fx);
		assert.deepEqual(result, { baseSha: fx.base, releaseSha: fx.merge, version: VERSION });
		fx.gh.commits.get(fx.merge).tree = "other-tree";
		await assert.rejects(validate(fx), /merge tree does not match its validated head tree/);
	});

	it("peels an annotated previous tag to its commit", async () => {
		const fx = mergedRelease();
		const tagObject = sha("annotated 1.0.0");
		fx.gh.tagObjects.set(tagObject, { type: "commit", sha: fx.previous });
		fx.gh.refs.set("tags/1.0.0", { type: "tag", sha: tagObject });
		await validate(fx);
	});

	it("rides out a long run of 5xx reads with doubling pauses", async () => {
		const fx = mergedRelease();
		fx.gh.failNext("pulls.get", 502, 503, 500, 500, 500, 504);
		await validate(fx);
		assert.deepEqual(sleeps, [1000, 2000, 4000, 8000, 16000, 32000]);

		const missing = mergedRelease();
		missing.gh.failNext("pulls.get", 404);
		await assert.rejects(validate(missing), (error) => error.status === 404);
		assert.equal(missing.gh.callNames().filter((name) => name === "pulls.get").length, 1, "4xx is not retried");
	});

	const tampered = [
		["an unmerged PR", (fx) => Object.assign(fx.pull, { merged: false }), /PR #7 is not merged\./],
		["a PR opened by someone else", (fx) => Object.assign(fx.pull, { user: { login: "mallory" } }), /was not created by notetweet-release-bot\[bot\]/],
		["a PR merged by someone else", (fx) => Object.assign(fx.pull, { merged_by: { login: "mallory" } }), /was not merged by chhoumann/],
		["a non-release branch", (fx) => (fx.pull.head.ref = "release/1.1"), /does not use a valid release branch/],
		["a fork head", (fx) => (fx.pull.head.repo.full_name = "mallory/notetweet"), /must originate from this repository/],
		["a different base branch", (fx) => (fx.pull.base.ref = "develop"), /base must be the default branch/],
		["a smuggled source file", (fx) => fx.gh.pullFiles.get(PR).push("main.ts"), /must change exactly/],
		["a missing provenance marker", (fx) => (fx.pull.body = "Notes."), /exactly one valid release provenance marker/],
		["a second injected marker", (fx) => (fx.pull.body += `\n${releasePrMarker(PLUGIN, VERSION, sha("x"))}`), /exactly one valid release provenance marker/],
		["a head off its recorded base", (fx) => (fx.gh.commits.get(fx.head).parents = [fx.previous]), /head does not descend directly from its recorded base/],
		["a rewritten head message", (fx) => (fx.gh.commits.get(fx.head).message += " edited"), /head commit message is invalid/],
		["a merge commit with two parents", (fx) => fx.gh.commits.get(fx.merge).parents.push(fx.head), /was not squash-merged directly onto its recorded base/],
		["a merge that changed the tree", (fx) => (fx.gh.commits.get(fx.merge).tree = "other-tree"), /merge tree does not match its validated head tree/],
		["a release commit off the default branch", (fx) => fx.gh.refs.set("heads/master", { type: "commit", sha: fx.base }), /Release commit [0-9a-f]{40} is not on current master\./],
		["a missing previous tag", (fx) => fx.gh.refs.delete("tags/1.0.0"), /Previous release tag 1\.0\.0 does not exist/],
		["a version tag on another commit", (fx) => fx.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: fx.base }), /Tag 1\.1\.0 points to .*, expected/],
	];
	for (const [label, mutate, error] of tampered) {
		it(`rejects ${label}`, async () => {
			const fx = mergedRelease();
			mutate(fx);
			await assert.rejects(validate(fx), error);
			assert.deepEqual(fx.gh.writes(), []);
		});
	}

	it("rejects a previous tag whose files exist but is not an ancestor of the base", async () => {
		const fx = mergedRelease();
		const stray = fx.gh.commit("stray release", []);
		for (const name of FILES) fx.gh.contents.set(`${stray}:${name}`, fx.gh.contents.get(`${fx.previous}:${name}`));
		fx.gh.refs.set("tags/1.0.0", { type: "commit", sha: stray });
		await assert.rejects(validate(fx), /Previous release tag 1\.0\.0 is not an ancestor of the base\./);
	});

	it("rejects a malformed PR number or plugin name before any API call", async () => {
		const fx = mergedRelease();
		await assert.rejects(validate(fx, { inputs: { prNumber: "7; rm" } }), /Release PR must be a positive PR number/);
		await assert.rejects(validate(fx, { inputs: { pluginName: "Note Tweet" } }), /plugin-name must match/);
		assert.deepEqual(fx.gh.callNames(), []);
	});
});

describe("resolveRelease", () => {
	async function resolve(fx, event) {
		return resolveRelease({
			github: fx.gh, repo: fx.gh.repo, core: fx.gh.core,
			inputs: { ...INPUTS, releasePr: String(PR) }, event,
		});
	}

	for (const ref of [`refs/heads/release-run/${VERSION}`, `refs/tags/${VERSION}`]) {
		it(`accepts the exact release source ${ref}`, async () => {
			const fx = mergedRelease();
			await resolve(fx, { ref, sha: fx.merge });
			assert.deepEqual(fx.gh.outputs, {
				"artifact-name": `release-payload-${fx.merge}`,
				"base-sha": fx.base,
				"release-sha": fx.merge,
				"pr-number": String(PR),
				"source-ref": ref,
				"source-sha": fx.merge,
				version: VERSION,
			});
		});
	}

	it("accepts trusted recovery from the current default-branch head", async () => {
		const fx = mergedRelease();
		const later = fx.gh.commit("docs: later", [fx.merge]);
		fx.gh.refs.set("heads/master", { type: "commit", sha: later });
		await resolve(fx, { ref: "refs/heads/master", sha: later });
	});

	for (const [label, eventFor] of [
		["an exact ref at another commit", (fx) => ({ ref: `refs/heads/release-run/${VERSION}`, sha: fx.base })],
		["a stale default-branch commit", (fx) => ({ ref: "refs/heads/master", sha: fx.base })],
		["a feature branch at the release commit", (fx) => ({ ref: "refs/heads/feature", sha: fx.merge })],
	]) {
		it(`rejects ${label}`, async () => {
			const fx = mergedRelease();
			await assert.rejects(resolve(fx, eventFor(fx)), /Release run must come from refs\/heads\/release-run\/1\.1\.0 or refs\/tags\/1\.1\.0/);
			assert.deepEqual(fx.gh.outputs, {});
		});
	}
});

describe("dispatchRelease", () => {
	async function dispatch(fx, eventName) {
		return dispatchRelease({
			github: fx.gh, repo: fx.gh.repo, core: fx.gh.core, eventName,
			inputs: {
				version: VERSION, releaseSha: fx.merge, prNumber: String(PR), pluginName: PLUGIN,
				releaseWorkflow: "release.yml", defaultBranch: "master",
			},
		});
	}

	it("pins a merge on a durable recovery branch and dispatches there", async () => {
		const fx = mergedRelease();
		assert.deepEqual(await dispatch(fx, "pull_request_target"), { dispatchRef: `release-run/${VERSION}` });
		assert.deepEqual(fx.gh.refs.get(`heads/release-run/${VERSION}`), { type: "commit", sha: fx.merge });
		const [, params] = fx.gh.calls.find(([name]) => name === "actions.createWorkflowDispatch");
		assert.deepEqual(params, {
			owner: OWNER, repo: REPO, workflow_id: "release.yml", ref: `release-run/${VERSION}`, inputs: { releasePr: "7" },
		});
		// A redelivered event reuses the branch.
		await dispatch(fx, "pull_request_target");
		assert.equal(fx.gh.writes("git.").length, 1);
	});

	it("refuses a recovery branch that points elsewhere", async () => {
		const fx = mergedRelease();
		fx.gh.refs.set(`heads/release-run/${VERSION}`, { type: "commit", sha: fx.base });
		await assert.rejects(dispatch(fx, "pull_request_target"), /Recovery branch release-run\/1\.1\.0 points to/);
		assert.deepEqual(fx.gh.writes(), []);
	});

	it("explains a stray branch named release-run", async () => {
		const fx = mergedRelease();
		fx.gh.refs.set("heads/release-run", { type: "commit", sha: fx.base });
		await assert.rejects(dispatch(fx, "pull_request_target"), /A branch named 'release-run' exists .* re-run release validation\./);
	});

	it("dispatches a workflow_dispatch recovery on the default branch without writing refs", async () => {
		const fx = mergedRelease();
		assert.deepEqual(await dispatch(fx, "workflow_dispatch"), { dispatchRef: "master" });
		assert.deepEqual(fx.gh.writes(), ["actions.createWorkflowDispatch"]);
	});
});
