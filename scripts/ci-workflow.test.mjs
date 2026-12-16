import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

// Runs the shipped release-history step of ci.yml against real git histories,
// the way a pull_request run sees them after a full-depth checkout.

const toolkit = fileURLToPath(new URL("../", import.meta.url));
const workflow = fs.readFileSync(path.join(toolkit, ".github/workflows/ci.yml"), "utf8");
const fixture = path.join(toolkit, "scripts/fixtures/notetweet-0.7.2");
const releasedManifest = JSON.parse(fs.readFileSync(path.join(fixture, "manifest.json"), "utf8"));
const releasedVersions = JSON.parse(fs.readFileSync(path.join(fixture, "versions.json"), "utf8"));

function runHistoryCheck(cwd) {
	const name = "Check versions.json against the last release";
	const step = workflow.split(`- name: ${name}\n`)[1]?.split("- name: ")[0];
	const script = step?.split("run: |\n")[1]?.match(/^(?: {18}.*\n|\n)+/)?.[0];
	assert.ok(script, `ci.yml has no "${name}" step`);
	// The step moves the sparse toolkit checkout out of the caller's workspace.
	fs.mkdirSync(path.join(cwd, ".release-toolkit/scripts"), { recursive: true });
	fs.copyFileSync(
		path.join(toolkit, "scripts/release-contract.mjs"),
		path.join(cwd, ".release-toolkit/scripts/release-contract.mjs"),
	);
	const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "opw-ci-temp-"));
	try {
		const result = spawnSync("bash", ["-eo", "pipefail", "-c", script.replace(/^ {18}/gm, "")], {
			cwd, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: runnerTemp },
		});
		assert.ifError(result.error);
		return result;
	} finally {
		fs.rmSync(path.join(cwd, ".release-toolkit"), { recursive: true, force: true });
		fs.rmSync(runnerTemp, { recursive: true, force: true });
	}
}

function repo(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "opw-ci-repo-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	git(root, "init", "-q", "-b", "master");
	return root;
}

function git(cwd, ...args) {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
		cwd, encoding: "utf8",
	});
}

function commit(root, { manifest = {}, versions = {}, tag } = {}) {
	const write = (name, value) => fs.writeFileSync(path.join(root, name), `${JSON.stringify(value, null, "\t")}\n`);
	write("manifest.json", { ...releasedManifest, ...manifest });
	write("versions.json", { ...releasedVersions, ...versions });
	git(root, "add", "-A");
	git(root, "commit", "-q", "--allow-empty", "-m", tag ?? "change");
	if (tag) git(root, "tag", tag);
}

it("fails the PR that rewrites a released versions.json entry (notetweet #112)", (t) => {
	const root = repo(t);
	commit(root, { tag: "0.7.2" });
	commit(root, { manifest: { minAppVersion: "1.13.4" }, versions: { "0.7.2": "1.13.4" } });
	const result = runHistoryCheck(root);
	assert.notEqual(result.status, 0, "PR CI accepted rewritten release history");
	assert.match(
		result.stderr,
		/versions\.json history diverges from the previous release tag: 0\.7\.2 is "1\.13\.4", released "1\.13\.0"\./,
	);
});

it("passes a PR that raises minAppVersion and leaves versions.json alone", (t) => {
	const root = repo(t);
	commit(root, { tag: "0.7.2" });
	commit(root, { manifest: { minAppVersion: "1.13.4" } });
	const result = runHistoryCheck(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /versions\.json history matches release 0\.7\.2\./);
});

it("passes the release PR that records the raised floor", (t) => {
	const root = repo(t);
	commit(root, { tag: "0.7.2" });
	commit(root, { manifest: { minAppVersion: "1.13.4" } });
	commit(root, { manifest: { minAppVersion: "1.13.4", version: "0.8.0" }, versions: { "0.8.0": "1.13.4" } });
	const result = runHistoryCheck(root);
	assert.equal(result.status, 0, result.stderr);
});

it("compares against the newest semver tag, not the newest string", (t) => {
	const root = repo(t);
	commit(root, { manifest: { version: "0.9.0" }, versions: { "0.9.0": "1.13.0" }, tag: "0.9.0" });
	commit(root, { manifest: { version: "0.10.0" }, versions: { "0.9.0": "1.13.0", "0.10.0": "1.13.0" }, tag: "0.10.0" });
	git(root, "tag", "v9.9.9");
	git(root, "tag", "9.9.9-beta.1");
	commit(root, { manifest: { version: "0.10.0" }, versions: { "0.9.0": "1.13.0", "0.10.0": "1.13.4" } });
	const result = runHistoryCheck(root);
	assert.notEqual(result.status, 0, "compared against an older tag and missed the rewrite");
	assert.match(result.stderr, /0\.10\.0 is "1\.13\.4", released "1\.13\.0"/);
});

it("ignores release tags that are not behind HEAD", (t) => {
	const root = repo(t);
	commit(root, { tag: "0.7.2" });
	git(root, "checkout", "-q", "-b", "other");
	commit(root, { manifest: { version: "0.8.0" }, versions: { "0.8.0": "1.13.0" }, tag: "0.8.0" });
	git(root, "checkout", "-q", "master");
	commit(root, { manifest: { minAppVersion: "1.13.4" } });
	const result = runHistoryCheck(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /matches release 0\.7\.2\./);
});

it("skips repos with no release tag or no versions.json", (t) => {
	const untagged = repo(t);
	commit(untagged);
	const noTag = runHistoryCheck(untagged);
	assert.equal(noTag.status, 0, noTag.stderr);
	assert.match(noTag.stdout, /No release tag behind HEAD/);

	const noVersions = repo(t);
	fs.writeFileSync(path.join(noVersions, "package.json"), "{}\n");
	git(noVersions, "add", "-A");
	git(noVersions, "commit", "-q", "-m", "init");
	git(noVersions, "tag", "1.0.0");
	const skipped = runHistoryCheck(noVersions);
	assert.equal(skipped.status, 0, skipped.stderr);
	assert.match(skipped.stdout, /No versions\.json/);
});
