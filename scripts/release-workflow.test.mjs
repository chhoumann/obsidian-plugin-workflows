import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { findStep, loadWorkflow, runStep, steps, toolkitRoot, workflowFiles } from "./test-support/workflows.mjs";

const release = loadWorkflow(".github/workflows/release.yml").workflow;
const RELEASE_WORKFLOWS = ["release-prepare.yml", "release-validate.yml", "release.yml"].map((name) =>
	loadWorkflow(`.github/workflows/${name}`),
);

function tempDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => {
		spawnSync("chmod", ["-R", "u+w", dir]);
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

// A build-job workspace that is also RUNNER_TEMP, with the toolkit where the
// seal step leaves it.
function checkout(t) {
	const root = tempDir(t, "opw-build-");
	const scripts = path.join(root, "release-toolkit", "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	fs.copyFileSync(path.join(toolkitRoot, "scripts/release-contract.mjs"), path.join(scripts, "release-contract.mjs"));
	fs.writeFileSync(path.join(root, "main.js"), "plugin");
	fs.writeFileSync(path.join(root, "manifest.json"), '{"id":"plugin","version":"1.0.0"}');
	fs.writeFileSync(path.join(root, "release-notes.md"), "notes");
	return root;
}

const assets = '["main.js","manifest.json"]';
const identity = {
	GITHUB_REPOSITORY: "chhoumann/plugin", PR_NUMBER: "1", VERSION: "1.0.0",
	BASE_SHA: "b".repeat(40), RELEASE_SHA: "c".repeat(40),
};
function assemble(root) {
	return runStep(findStep(release, "Assemble verified release payload"), root, {
		RUNNER_TEMP: root, RELEASE_ASSETS: assets, ...identity,
		NOTES_SHA256: createHash("sha256").update("notes").digest("hex"),
	});
}
function validateAttestationInputs(root, overrides = {}) {
	return runStep(findStep(release, "Validate attestation inputs"), root, {
		RUNNER_TEMP: root, GITHUB_REPOSITORY: identity.GITHUB_REPOSITORY, RELEASE_ASSETS: assets, MANIFEST_ID: "plugin",
		EXPECTED_BASE: identity.BASE_SHA, EXPECTED_PR: "1", EXPECTED_SHA: identity.RELEASE_SHA, EXPECTED_VERSION: "1.0.0",
		...overrides,
	});
}

describe("build payload", () => {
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

	it("checks asset bytes and the release identity again before attesting", (t) => {
		const root = checkout(t);
		const build = assemble(root);
		assert.equal(build.status, 0, build.stderr);
		const valid = validateAttestationInputs(root);
		assert.equal(valid.status, 0, valid.stderr);
		assert.match(valid.stdout, /"assets":\["main\.js","manifest\.json"\]/);
		const otherPr = validateAttestationInputs(root, { EXPECTED_PR: "2" });
		assert.match(otherPr.stderr, /Release context does not match the validated release identity/);
		fs.writeFileSync(path.join(root, "release-payload", "main.js"), "edited");
		const drift = validateAttestationInputs(root);
		assert.notEqual(drift.status, 0);
		assert.match(drift.stderr, /does not match its manifest: main.js/);
	});

	it("rejects an attestation from a different revision of the same workflow", (t) => {
		const root = checkout(t);
		// Stand in for gh's signer check. Without the flag gh permits either revision.
		fs.writeFileSync(path.join(root, "gh"), `#!/usr/bin/env bash
while (( $# )); do
    if [[ $1 == --signer-digest && $2 != "$ATTESTED_SHA" ]]; then exit 1; fi
    shift
done
`, { mode: 0o755 });
		const digest = "a".repeat(40);
		const verify = (sha) => runStep(findStep(release, "Verify GitHub attestations"), root, {
			PATH: `${root}:${process.env.PATH}`, RELEASE_ASSETS: assets,
			SIGNER_DIGEST: digest, ATTESTED_SHA: sha, EXPECTED_SOURCE_SHA: "c".repeat(40),
		});
		assert.equal(verify(digest).status, 0);
		assert.notEqual(verify("b".repeat(40)).status, 0, "accepted a different signer digest");
		assert.equal(findStep(release, "Verify GitHub attestations").env.SIGNER_DIGEST, "${{ job.workflow_sha }}");
	});
});

describe("release toolkit trust boundary", () => {
	const buildSteps = release.jobs.build.steps.map((step) => step.name);
	const callerSteps = ["Install dependencies", "Build release assets", "Install documentation dependencies", "Verify"];

	it("seals the toolkit outside the release tree before any caller command, and verifies it after", () => {
		const seal = buildSteps.indexOf("Install and seal release toolkit");
		const verify = buildSteps.indexOf("Verify sealed release toolkit");
		const callerIndexes = callerSteps.map((name) => buildSteps.indexOf(name));
		assert.ok(callerIndexes.every((index) => index > seal && index < verify), "caller commands must run between seal and verify");
		release.jobs.build.steps.forEach((step, index) => {
			const usesToolkit = /release-toolkit/.test(step.run ?? "");
			if (usesToolkit && index > Math.min(...callerIndexes) && index !== verify) {
				assert.ok(index > verify, `"${step.name}" uses the toolkit after caller commands without verifying it`);
			}
			assert.doesNotMatch(step.run ?? "", /\.release-toolkit\/|--dir \.release-toolkit/, `"${step.name}" uses the in-tree toolkit path`);
		});
	});

	// Runs the shipped seal step (real pnpm install), then the verify step.
	function sealedToolkit(t) {
		const workspace = tempDir(t, "opw-seal-ws-");
		const runnerTemp = tempDir(t, "opw-seal-tmp-");
		// Stand in for the toolkit checkout with the working tree under test.
		const checkoutDir = path.join(workspace, ".release-toolkit");
		fs.cpSync(path.join(toolkitRoot, "scripts"), path.join(checkoutDir, "scripts"), { recursive: true });
		for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
			fs.copyFileSync(path.join(toolkitRoot, file), path.join(checkoutDir, file));
		}
		const output = path.join(runnerTemp, "github-output");
		const seal = runStep(findStep(release, "Install and seal release toolkit"), workspace, {
			RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: output,
		});
		assert.equal(seal.status, 0, seal.stderr);
		assert.equal(fs.existsSync(path.join(workspace, ".release-toolkit")), false, "the toolkit must leave the release tree");
		const digest = /^digest=([0-9a-f]{64})$/m.exec(fs.readFileSync(output, "utf8"))?.[1];
		assert.ok(digest, "seal must record a digest output");
		const toolkit = path.join(runnerTemp, "release-toolkit");
		const verify = () => runStep(findStep(release, "Verify sealed release toolkit"), workspace, {
			RUNNER_TEMP: runnerTemp, TOOLKIT_DIGEST: digest,
		});
		return { toolkit, verify };
	}

	const tampers = [
		["an edited script", (toolkit) => fs.appendFileSync(path.join(toolkit, "scripts/release-contract.mjs"), "\n// patched\n")],
		["an added module", (toolkit) => fs.writeFileSync(path.join(toolkit, "scripts/extra.mjs"), "")],
		["a replaced dependency", (toolkit) => {
			const parser = path.join(toolkit, "node_modules/conventional-commits-parser");
			fs.rmSync(parser);
			fs.symlinkSync(toolkit, parser);
		}],
		["a mode change", (toolkit) => fs.chmodSync(path.join(toolkit, "scripts/release-plan.mjs"), 0o755)],
	];
	for (const [label, tamper] of tampers) {
		// The step runs on ubuntu runners and relies on GNU find.
		it(`fails the release on ${label} made by a caller command`, { skip: process.platform !== "linux" }, (t) => {
			const { toolkit, verify } = sealedToolkit(t);
			const clean = verify();
			assert.equal(clean.status, 0, clean.stderr);
			assert.throws(() => fs.appendFileSync(path.join(toolkit, "scripts/release-contract.mjs"), "x"), /EACCES/);
			spawnSync("chmod", ["-R", "u+w", toolkit]);
			tamper(toolkit);
			spawnSync("chmod", ["-R", "a-w", toolkit]);
			const tampered = verify();
			assert.equal(tampered.status, 1);
			assert.match(tampered.stdout, /::error::The release toolkit changed while the caller's commands ran\./);
		});
	}
});

describe("workflow hygiene", () => {
	for (const file of workflowFiles()) {
		const { text, workflow } = loadWorkflow(file);

		it(`${file} pins every action to a full commit SHA`, () => {
			for (const line of text.split("\n").filter((candidate) => /^\s*(- )?uses:/.test(candidate))) {
				assert.match(line, /uses: (\.\/\S+|[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+)(\s|$)/, line.trim());
			}
		});

		it(`${file} never interpolates expressions into shell or script code`, () => {
			for (const { step } of steps(workflow)) {
				assert.doesNotMatch(step.run ?? "", /\$\{\{/, `run block of "${step.name}"`);
				assert.doesNotMatch(step.with?.script ?? "", /\$\{\{/, `script of "${step.name}"`);
			}
		});
	}

	for (const { file, workflow } of RELEASE_WORKFLOWS) {
		it(`${file} grants nothing by default and scopes every job`, () => {
			assert.deepEqual(workflow.permissions, {});
			for (const [name, job] of Object.entries(workflow.jobs)) {
				assert.ok(job.permissions, `job ${name} must declare its permissions`);
			}
		});
	}

	it("checks out the toolkit only at the reusable workflow's own commit, then moves it out of the workspace", () => {
		for (const { file, workflow } of [...RELEASE_WORKFLOWS, loadWorkflow(".github/workflows/pr-title.yml")]) {
			for (const { job, index, step, steps: jobSteps } of steps(workflow)) {
				const script = `${step.run ?? ""}${step.with?.script ?? ""}`;
				if (step.with?.path === ".release-toolkit") {
					assert.equal(step.with.repository, "${{ job.workflow_repository }}", `${file} ${job}`);
					assert.equal(step.with.ref, "${{ job.workflow_sha }}", `${file} ${job}`);
					assert.equal(step.with["persist-credentials"], false, `${file} ${job}`);
				}
				if (!script.includes("release-toolkit/scripts")) continue;
				const earlier = jobSteps.slice(0, index);
				assert.ok(
					earlier.some((candidate) => /mv \.release-toolkit "\$RUNNER_TEMP\/release-toolkit"/.test(candidate.run ?? "")),
					`${file} ${job}: "${step.name}" runs the toolkit before it is moved to RUNNER_TEMP`,
				);
			}
		}
	});
});

describe("release commit classification", () => {
	const classify = findStep(loadWorkflow(".github/workflows/release-prepare.yml").workflow, "Classify current commit");

	it("follows the version change, not the commit message", (t) => {
		const root = tempDir(t, "opw-classify-");
		const output = path.join(root, "output");
		const git = (...args) => {
			const result = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: root, encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		};
		const classified = (message, pkg) => {
			fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg));
			git("add", "package.json");
			git("commit", "--allow-empty", "-m", message);
			fs.writeFileSync(output, "");
			const result = runStep(classify, root, { GITHUB_OUTPUT: output });
			assert.equal(result.status, 0, result.stderr);
			return fs.readFileSync(output, "utf8").trim();
		};
		git("init", "--quiet");
		git("commit", "--allow-empty", "-m", "root");
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
		git("add", "package.json");
		git("commit", "-m", "chore: start");
		assert.equal(classified("feat: ship it", { version: "1.1.0" }), "release-commit=true");
		assert.equal(classified("release(version): Release notes page", { version: "1.1.0", private: true }), "release-commit=false");
	});
});

describe("github-script shims", () => {
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	const modules = ["release-forensics.mjs", "release-prepare.mjs", "release-publish.mjs"];

	/** Every value in the options a shim passes, except the clients it forwards. */
	function leaves(value, at = "options", out = []) {
		if (value && typeof value === "object") {
			for (const [key, child] of Object.entries(value)) {
				if (!["github", "core", "repo"].includes(key) || at !== "options") leaves(child, `${at}.${key}`, out);
			}
		} else {
			out.push([at, value]);
		}
		return out;
	}

	for (const { file, workflow } of RELEASE_WORKFLOWS) {
		for (const { step } of steps(workflow).filter(({ step }) => step.uses?.startsWith("actions/github-script@"))) {
			it(`${file} "${step.name}" is a thin call into the toolkit that forwards every input`, async (t) => {
				const script = step.with.script;
				assert.ok(script.trim().split("\n").length <= 25, "a shim stays a few lines; logic belongs in scripts/");
				const runnerTemp = tempDir(t, "opw-shim-");
				const stubs = path.join(runnerTemp, "release-toolkit", "scripts");
				fs.mkdirSync(stubs, { recursive: true });
				for (const module of modules) {
					const names = Object.keys(await import(`./${module}`));
					fs.writeFileSync(path.join(stubs, module), names.map((name) =>
						`export const ${name} = async (...args) => { globalThis.shimCalls.push([${JSON.stringify(`${module}#${name}`)}, args]); return "stub"; };`,
					).join("\n"));
				}
				// Distinct numeric values survive Number() and JSON.parse() in a shim.
				const declared = Object.keys(step.env ?? {});
				const env = { RUNNER_TEMP: runnerTemp, GITHUB_REPOSITORY: "chhoumann/plugin" };
				const values = Object.fromEntries(declared.map((key, index) => [key, String(900001 + index)]));
				Object.assign(env, values);
				const github = { client: "github" };
				const core = { setOutput() {} };
				const context = { repo: { owner: "chhoumann", repo: "plugin" } };
				globalThis.shimCalls = [];
				await new AsyncFunction("github", "context", "core", "process", script)(github, context, core, { env });

				assert.equal(globalThis.shimCalls.length, 1, "a shim makes exactly one toolkit call");
				const [[target, [options]]] = globalThis.shimCalls;
				assert.match(target, /^release-(forensics|prepare|publish)\.mjs#\w+$/);
				assert.equal(options.github, github);
				assert.equal(options.repo, context.repo);
				for (const [at, value] of leaves(options)) {
					assert.ok(value !== undefined && !Number.isNaN(value), `${target} receives ${at} = ${value}`);
				}
				const passed = JSON.stringify(options);
				for (const key of declared) {
					assert.ok(passed.includes(values[key]), `${target} never receives the step's ${key}`);
				}
			});
		}
	}
});
