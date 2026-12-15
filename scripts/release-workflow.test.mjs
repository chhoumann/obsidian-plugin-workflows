import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const toolkit = fileURLToPath(new URL("../", import.meta.url));
const workflow = fs.readFileSync(path.join(toolkit, ".github/workflows/release.yml"), "utf8");

// Run the shipped Bash blocks as the runner does, including pipeline failures.
function runStep(name, cwd, env) {
	const step = workflow.split(`- name: ${name}\n`)[1]?.split("- name: ")[0];
	const script = step?.split("run: |\n")[1]?.match(/^(?: {18}.*\n|\n)+/)?.[0];
	assert.ok(script, `missing run block for ${name}`);
	const result = spawnSync("bash", ["-eo", "pipefail", "-c", script.replace(/^ {18}/gm, "")], {
		cwd, encoding: "utf8", env: { ...process.env, ...env },
	});
	assert.ifError(result.error);
	return result;
}

function checkout(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "opw-build-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const scripts = path.join(root, ".release-toolkit", "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	fs.copyFileSync(path.join(toolkit, "scripts/release-contract.mjs"), path.join(scripts, "release-contract.mjs"));
	fs.writeFileSync(path.join(root, "main.js"), "plugin");
	fs.writeFileSync(path.join(root, "manifest.json"), '{"id":"plugin","version":"1.0.0"}');
	fs.writeFileSync(path.join(root, "release-notes.md"), "notes");
	return root;
}

const assets = '["main.js","manifest.json"]';
function assemble(root) {
	return runStep("Assemble verified release payload", root, {
		RUNNER_TEMP: root, RELEASE_ASSETS: assets, PR_NUMBER: "1", VERSION: "1.0.0",
		NOTES_SHA256: createHash("sha256").update("notes").digest("hex"),
	});
}

for (const name of ["main.js", "release-notes.md"]) {
	it(`rejects a symlink at the original ${name} before copying`, (t) => {
		const root = checkout(t);
		const source = path.join(root, name);
		fs.renameSync(source, `${source}.real`);
		fs.symlinkSync(`${source}.real`, source);
		assert.notEqual(assemble(root).status, 0, `copied symlinked ${name}`);
		assert.equal(fs.existsSync(path.join(root, "release-payload", name)), false);
	});
}

it("rejects notes changed by a caller build after planning", (t) => {
	const root = checkout(t);
	fs.writeFileSync(path.join(root, "release-notes.md"), "different");
	assert.notEqual(assemble(root).status, 0, "accepted notes that drifted after planning");
});

it("checks asset bytes again before attesting the downloaded payload", (t) => {
	const root = checkout(t);
	const build = assemble(root);
	assert.equal(build.status, 0, build.stderr);
	const validate = () => runStep("Validate attestation inputs", root, {
		EXPECTED_PR: "1", EXPECTED_VERSION: "1.0.0", MANIFEST_ID: "plugin", RELEASE_ASSETS: assets,
	});
	const valid = validate();
	assert.equal(valid.status, 0, valid.stderr);
	fs.writeFileSync(path.join(root, "release-payload", "main.js"), "edited");
	const drift = validate();
	assert.notEqual(drift.status, 0);
	assert.match(drift.stderr, /does not match its manifest: main.js/);
});

it("rejects an attestation from a different revision of the same workflow", (t) => {
	const root = checkout(t);
	// Stand in for gh's signer check. Without the flag gh permits either revision.
	fs.writeFileSync(path.join(root, "gh"), `#!/bin/bash
while (( $# )); do
    if [[ $1 == --signer-digest && $2 != "$ATTESTED_SHA" ]]; then exit 1; fi
    shift
done
`, { mode: 0o755 });
	const digest = "a".repeat(40);
	const verify = (sha) => runStep("Verify GitHub attestations", root, {
		PATH: `${root}:${process.env.PATH}`, RELEASE_ASSETS: assets,
		SIGNER_DIGEST: digest, ATTESTED_SHA: sha, EXPECTED_SOURCE_SHA: "c".repeat(40),
	});
	assert.equal(verify(digest).status, 0);
	assert.notEqual(verify("b".repeat(40)).status, 0, "accepted a different signer digest");
	assert.match(workflow, /SIGNER_DIGEST: \$\{\{ job\.workflow_sha \}\}/);
});
