// Reads the shipped workflow files and runs their steps the way the runner does.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const toolkitRoot = fileURLToPath(new URL("../../", import.meta.url));

/** @param {string} file A path relative to the repository root. */
export function loadWorkflow(file) {
	const text = fs.readFileSync(path.join(toolkitRoot, file), "utf8");
	return { file, text, workflow: parse(text) };
}

/** @returns {string[]} Every workflow and caller template, relative to the repository root. */
export function workflowFiles() {
	return [".github/workflows", "templates/caller-workflows"].flatMap((directory) =>
		fs
			.readdirSync(path.join(toolkitRoot, directory))
			.filter((name) => name.endsWith(".yml"))
			.map((name) => `${directory}/${name}`),
	);
}

/** @param {any} workflow @returns {Array<{ job: string; index: number; step: any; steps: any[] }>} */
export function steps(workflow) {
	return Object.entries(workflow.jobs ?? {}).flatMap(([job, definition]) =>
		(/** @type {any} */ (definition).steps ?? []).map((step, index, all) => ({ job, index, step, steps: all })),
	);
}

/** @param {any} workflow @param {string} name */
export function findStep(workflow, name) {
	const matches = steps(workflow).filter(({ step }) => step.name === name);
	assert.equal(matches.length, 1, `expected exactly one step named "${name}"`);
	return matches[0].step;
}

/** Runs a step's Bash block with the runner's flags, including pipefail. */
export function runStep(step, cwd, env) {
	assert.equal(typeof step.run, "string", `step "${step.name}" has no run block`);
	const result = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
		cwd, encoding: "utf8", env: { ...process.env, ...env },
	});
	assert.ifError(result.error);
	return result;
}
