// Merged-release-PR forensics shared by release-validate.yml (stage 2) and the
// resolve job of release.yml (stage 3). Both stages re-derive the release from
// nothing but the PR number, so a replayed or recovered run proves the same
// facts as the run at merge time.

import fs from "node:fs";
import path from "node:path";
import {
	assertCommitSha,
	assertPluginName,
	assertPullNumber,
	assertReleaseVersion,
	recoveryBranch,
	releaseBranchVersion,
	releaseCommitMessage,
	releasePrMarkerBases,
	releaseTitle,
	resolveReleaseConfig,
	validateReleasePr,
} from "./release-contract.mjs";
import {
	assertAncestor,
	assertBranchNamespaceFree,
	getBranchSha,
	getRef,
	resolveTagCommit,
	retryRead,
} from "./release-github.mjs";

/**
 * @typedef {import("./release-github.mjs").GitHub} GitHub
 * @typedef {import("./release-github.mjs").Repo} Repo
 * @typedef {{ name?: string; ref: string; sha: string }} RunEvent
 * @typedef {{
 *   pluginName: string;
 *   defaultBranch: string;
 *   packageManager: string;
 *   botAppSlug: string;
 *   mergerLogin?: string;
 * }} ReleaseInputs
 */

/**
 * Proves a merged PR is the bot's standing release PR, squash-merged unchanged
 * by the expected maintainer, and returns the release identity it records.
 * @param {{ github: GitHub; repo: Repo; pullNumber: number; inputs: ReleaseInputs }} options
 */
export async function validateMergedReleasePr({ github, repo, pullNumber, inputs }) {
	const plugin = assertPluginName(inputs.pluginName);
	const config = resolveReleaseConfig({ packageManager: inputs.packageManager });
	const botLogin = `${inputs.botAppSlug}[bot]`;
	const mergerLogin = inputs.mergerLogin || repo.owner;
	const repository = `${repo.owner}/${repo.repo}`;
	const pr = `PR #${pullNumber}`;

	const { data: pull } = await retryRead(() =>
		github.rest.pulls.get({ ...repo, pull_number: pullNumber }),
	);
	if (!pull.merged || pull.state !== "closed" || !pull.merged_at || !pull.merge_commit_sha) {
		throw new Error(`${pr} is not merged.`);
	}
	if (pull.user?.login !== botLogin) throw new Error(`${pr} was not created by ${botLogin}.`);
	if (pull.merged_by?.login !== mergerLogin) throw new Error(`${pr} was not merged by ${mergerLogin}.`);
	const version = releaseBranchVersion(pull.head.ref);
	if (!version) throw new Error(`${pr} does not use a valid release branch.`);

	const files = await retryRead(() =>
		github.paginate(github.rest.pulls.listFiles, { ...repo, pull_number: pullNumber, per_page: 100 }),
	);
	const changedFiles = files.map((/** @type {{ filename: string }} */ file) => file.filename).sort();
	// The contract owns the PR shape: base branch, head repository, branch,
	// title and the exact version-file set.
	validateReleasePr(
		{
			baseRef: pull.base.ref,
			branch: pull.head.ref,
			changedFiles,
			defaultBranch: inputs.defaultBranch,
			headRepository: pull.head.repo?.full_name ?? "",
			repository,
			title: pull.title,
			version,
		},
		config,
	);

	// The body also carries commit-derived release notes, so provenance binds
	// to exactly one marker: ambiguity fails loudly.
	const bases = releasePrMarkerBases(plugin, version, pull.body || "");
	if (bases.length !== 1) {
		throw new Error(`${pr} must carry exactly one valid release provenance marker.`);
	}
	const baseSha = bases[0];

	const { data: headCommit } = await retryRead(() =>
		github.rest.git.getCommit({ ...repo, commit_sha: pull.head.sha }),
	);
	if (headCommit.parents.length !== 1 || headCommit.parents[0].sha !== baseSha) {
		throw new Error(`${pr} head does not descend directly from its recorded base.`);
	}
	if (headCommit.message.trim() !== releaseCommitMessage(plugin, version, baseSha)) {
		throw new Error(`${pr} head commit message is invalid.`);
	}

	const releaseSha = assertCommitSha(pull.merge_commit_sha, "Merge commit");
	const { data: releaseCommit } = await retryRead(() =>
		github.rest.git.getCommit({ ...repo, commit_sha: releaseSha }),
	);
	if (releaseCommit.parents.length !== 1 || releaseCommit.parents[0].sha !== baseSha) {
		throw new Error(`${pr} was not squash-merged directly onto its recorded base.`);
	}
	// GitHub's "Default to pull request title" squash setting omits the " (#N)"
	// suffix; both subjects are generated, so both are accepted.
	const title = releaseTitle(version);
	const mergeSubject = releaseCommit.message.split("\n", 1)[0];
	if (mergeSubject !== title && mergeSubject !== `${title} (#${pullNumber})`) {
		throw new Error(`${pr} merge commit message is invalid.`);
	}
	if (releaseCommit.tree.sha !== headCommit.tree.sha) {
		throw new Error(`${pr} merge tree does not match its validated head tree.`);
	}
	return { baseSha, changedFiles, config, pull, releaseSha, version };
}

/**
 * Binds the run to the release: either an exact release source (`exactRefs` at
 * the release commit) or a trusted recovery from the current default-branch
 * head, which re-derives everything from the PR number. Either way the
 * release commit must be on the current default branch.
 * @param {{
 *   github: GitHub; repo: Repo; releaseSha: string; defaultBranch: string; event: RunEvent;
 *   exactRefs: string[]; recoveryEvent?: string;
 * }} options
 */
export async function assertRunSource({ github, repo, releaseSha, defaultBranch, event, exactRefs, recoveryEvent }) {
	const branchSha = await getBranchSha(github, repo, defaultBranch);
	const exactSource = exactRefs.includes(event.ref) && event.sha === releaseSha;
	const trustedRecovery =
		(!recoveryEvent || event.name === recoveryEvent) &&
		event.ref === `refs/heads/${defaultBranch}` &&
		event.sha === branchSha;
	if (!exactSource && !trustedRecovery) {
		const recovery = `${recoveryEvent ? `a ${recoveryEvent} from ` : ""}the current ${defaultBranch} head`;
		throw new Error(
			`Release run must come from ${exactRefs.join(" or ")} at ${releaseSha}, or from ` +
				`${recovery} for recovery; got ${event.name ?? "a run"} on ${event.ref} at ${event.sha}.`,
		);
	}
	await assertAncestor(
		github, repo, releaseSha, branchSha, `Release commit ${releaseSha} is not on current ${defaultBranch}.`,
	);
}

/**
 * @param {GitHub} github @param {Repo} repo @param {string[]} files @param {string} ref @param {string} root
 */
async function downloadVersionFiles(github, repo, files, ref, root) {
	fs.mkdirSync(root, { recursive: true });
	for (const file of files) {
		const { data } = await retryRead(() => github.rest.repos.getContent({ ...repo, path: file, ref }));
		if (Array.isArray(data) || data.type !== "file" || data.encoding !== "base64" || typeof data.content !== "string") {
			throw new Error(`Unable to read regular release file ${file} at ${ref}.`);
		}
		fs.writeFileSync(path.join(root, file), Buffer.from(data.content, "base64"), { flag: "wx" });
	}
}

/**
 * Stage 2: full forensics of a merged release PR. Downloads the version files at
 * the base, release and previous-tag commits into `tempDir` and writes the PR
 * shape to release-pr.json, for `release-contract.mjs validate-release`.
 * The merge event runs from the default branch at the merge commit; an explicit
 * workflow_dispatch recovery runs from the current default-branch head.
 * @param {{ github: GitHub; repo: Repo; core: any; inputs: ReleaseInputs & { prNumber: string }; event: RunEvent; tempDir: string }} options
 */
export async function validateRelease({ github, repo, core, inputs, event, tempDir }) {
	const pullNumber = assertPullNumber(inputs.prNumber, "Release PR");
	const { baseSha, changedFiles, config, pull, releaseSha, version } = await validateMergedReleasePr({
		github, repo, pullNumber, inputs,
	});
	await assertRunSource({
		github,
		repo,
		releaseSha,
		defaultBranch: inputs.defaultBranch,
		event,
		exactRefs: [`refs/heads/${inputs.defaultBranch}`],
		recoveryEvent: "workflow_dispatch",
	});

	const baseRoot = path.join(tempDir, "release-base");
	await downloadVersionFiles(github, repo, config.files, baseSha, baseRoot);
	await downloadVersionFiles(github, repo, config.files, releaseSha, path.join(tempDir, "release-candidate"));

	// The contract re-validates full synchronization; this only locates the
	// previous release tag to download.
	const baseVersion = JSON.parse(fs.readFileSync(path.join(baseRoot, "package.json"), "utf8"))?.version;
	assertReleaseVersion(baseVersion);
	const previousTagSha = await resolveTagCommit(github, repo, baseVersion);
	if (!previousTagSha) throw new Error(`Previous release tag ${baseVersion} does not exist.`);
	await downloadVersionFiles(github, repo, config.files, previousTagSha, path.join(tempDir, "release-previous"));
	await assertAncestor(
		github, repo, previousTagSha, baseSha, `Previous release tag ${baseVersion} is not an ancestor of the base.`,
	);

	const existingTagSha = await resolveTagCommit(github, repo, version);
	if (existingTagSha && existingTagSha !== releaseSha) {
		throw new Error(`Tag ${version} points to ${existingTagSha}, expected ${releaseSha}.`);
	}

	const prInput = {
		baseRef: pull.base.ref,
		branch: pull.head.ref,
		changedFiles,
		defaultBranch: inputs.defaultBranch,
		headRepository: pull.head.repo?.full_name ?? "",
		repository: `${repo.owner}/${repo.repo}`,
		title: pull.title,
		version,
	};
	fs.writeFileSync(path.join(tempDir, "release-pr.json"), `${JSON.stringify(prInput, null, 2)}\n`, { flag: "wx" });
	core.setOutput("version", version);
	core.setOutput("release-sha", releaseSha);
	core.setOutput("pr-number", String(pullNumber));
	return { baseSha, releaseSha, version };
}

/**
 * Stage 2 handoff. A merge event pins the release commit on a durable
 * release-run/<version> branch and dispatches there, so a failed release stage
 * replays at the exact commit. A workflow_dispatch recovery dispatches on the
 * default branch instead: the release stage then runs the consumer's current
 * stub and toolkit pins (which is what makes "bump the pins, then recover"
 * work), and its trusted-recovery source check re-verifies the exact commit.
 * It also writes no refs, which some Actions tokens reject for older commits.
 * @param {{
 *   github: GitHub; repo: Repo; core: any; eventName: string;
 *   inputs: { version: string; releaseSha: string; prNumber: string; pluginName: string; releaseWorkflow: string; defaultBranch: string };
 * }} options
 */
export async function dispatchRelease({ github, repo, core, eventName, inputs }) {
	const version = assertReleaseVersion(inputs.version);
	const releaseSha = assertCommitSha(inputs.releaseSha, "Release SHA");
	const pullNumber = assertPullNumber(inputs.prNumber, "Release PR");
	let dispatchRef = inputs.defaultBranch;
	if (eventName !== "workflow_dispatch") {
		await assertBranchNamespaceFree(github, repo, "release-run", "re-run release validation");
		const runBranch = recoveryBranch(version);
		const existing = await getRef(github, repo, `heads/${runBranch}`);
		if (existing && existing.sha !== releaseSha) {
			throw new Error(`Recovery branch ${runBranch} points to ${existing.sha}, expected ${releaseSha}.`);
		}
		if (!existing) {
			await github.rest.git.createRef({ ...repo, ref: `refs/heads/${runBranch}`, sha: releaseSha });
		}
		dispatchRef = runBranch;
	}
	await github.rest.actions.createWorkflowDispatch({
		...repo,
		workflow_id: inputs.releaseWorkflow,
		ref: dispatchRef,
		inputs: { releasePr: String(pullNumber) },
	});
	core.notice(`Dispatched ${inputs.pluginName} ${version} from release PR #${pullNumber} at ${dispatchRef}.`);
	return { dispatchRef };
}

/**
 * Stage 3 resolve: re-validates the merged PR and accepts the run only from the
 * exact release-run/<version> branch or version tag at the release commit, or
 * from the current default-branch head for workflow recovery.
 * @param {{ github: GitHub; repo: Repo; core: any; inputs: ReleaseInputs & { releasePr: string }; event: RunEvent }} options
 */
export async function resolveRelease({ github, repo, core, inputs, event }) {
	const pullNumber = assertPullNumber(inputs.releasePr, "release-pr");
	const { baseSha, releaseSha, version } = await validateMergedReleasePr({
		github, repo, pullNumber, inputs,
	});
	await assertRunSource({
		github,
		repo,
		releaseSha,
		defaultBranch: inputs.defaultBranch,
		event,
		exactRefs: [`refs/heads/${recoveryBranch(version)}`, `refs/tags/${version}`],
	});
	core.setOutput("artifact-name", `release-payload-${releaseSha}`);
	core.setOutput("base-sha", baseSha);
	core.setOutput("release-sha", releaseSha);
	core.setOutput("pr-number", String(pullNumber));
	core.setOutput("source-ref", event.ref);
	core.setOutput("source-sha", event.sha);
	core.setOutput("version", version);
	core.notice(`Validated release PR #${pullNumber} for ${version} at ${releaseSha}.`);
	return { baseSha, releaseSha, version };
}
