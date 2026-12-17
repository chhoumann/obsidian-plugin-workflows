// Stage 1 of the release pipeline (release-prepare.yml): resolve the tested
// commit, then author or refresh the single standing release PR as the
// release-bot App, closing any old-version release PR the new plan supersedes.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	assertCommitSha,
	assertPluginName,
	assertReleaseVersion,
	releaseBranch,
	releaseBranchVersion,
	releaseCommitMessage,
	releasePrMarker,
	releasePrMarkerBases,
	releaseTitle,
	resolveReleaseConfig,
} from "./release-contract.mjs";
import { assertBranchNamespaceFree, getBranchSha, getRef } from "./release-github.mjs";

/**
 * @typedef {import("./release-github.mjs").GitHub} GitHub
 * @typedef {import("./release-github.mjs").Repo} Repo
 */

// GitHub caps PR bodies at 65536 characters; this leaves headroom for the
// fixed lines around the notes.
const MAX_NOTES_LENGTH = 60000;

/**
 * @param {{ github: GitHub; repo: Repo; targetSha: string; defaultBranch: string }} options
 * @returns {Promise<string>} The commit to plan from: the input, or the default-branch head.
 */
export async function resolveTargetSha({ github, repo, targetSha, defaultBranch }) {
	const sha = targetSha || (await getBranchSha(github, repo, defaultBranch));
	return assertCommitSha(sha, "target SHA");
}

/**
 * The planner bumps from the current version, so that version must already be
 * a published stable release. Otherwise a failed release would be skipped.
 * @param {{ github: GitHub; repo: Repo; root: string }} options
 */
export async function assertCurrentReleasePublished({ github, repo, root }) {
	const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	assertReleaseVersion(version);
	const releases = await github.paginate(github.rest.repos.listReleases, { ...repo, per_page: 100 });
	const matches = releases.filter((/** @type {any} */ release) => release.tag_name === version);
	if (matches.length !== 1 || matches[0].draft || matches[0].prerelease || !matches[0].published_at) {
		throw new Error(
			`Current version ${version} does not have exactly one published stable GitHub release. ` +
				"Recover that release before planning another version.",
		);
	}
}

/**
 * Reads the plan job's artifact and proves it is exactly the planned version
 * files and notes.
 * @param {string} root @param {{ baseSha: string; version: string; notesSha256: string; files: string[] }} expected
 */
function readVersionFilesArtifact(root, expected) {
	const metadata = JSON.parse(fs.readFileSync(path.join(root, "release-version-files.json"), "utf8"));
	if (metadata.schemaVersion !== 1 || metadata.baseSha !== expected.baseSha || metadata.version !== expected.version) {
		throw new Error("Release artifact metadata does not match workflow outputs.");
	}
	const expectedFiles = [...expected.files].sort();
	if (
		!Array.isArray(metadata.files) ||
		JSON.stringify(metadata.files.map((/** @type {any} */ entry) => entry?.name).sort()) !==
			JSON.stringify(expectedFiles)
	) {
		throw new Error("Release artifact metadata has an invalid file list.");
	}
	const sha256 = (/** @type {Buffer} */ contents) => crypto.createHash("sha256").update(contents).digest("hex");
	const readRegular = (/** @type {string} */ name) => {
		const stat = fs.lstatSync(path.join(root, name));
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid release artifact: ${name}`);
		return fs.readFileSync(path.join(root, name));
	};
	const files = expectedFiles.map((name) => {
		const entry = metadata.files.find((/** @type {any} */ candidate) => candidate.name === name);
		const contents = readRegular(name);
		if (entry.sha256 !== sha256(contents) || entry.size !== contents.byteLength) {
			throw new Error(`Release artifact digest mismatch: ${name}`);
		}
		return { name, contents };
	});
	const notesRaw = readRegular("release-notes.md");
	if (sha256(notesRaw) !== expected.notesSha256) {
		throw new Error("Release artifact digest mismatch: release-notes.md");
	}
	// The notes derive from commit messages, so escape raw HTML: no commit text
	// may open a tag (e.g. <details>) or comment that hides or restyles the
	// rendered body, and the provenance marker must stay the body's only
	// marker-shaped comment. The generator emits pure Markdown, so escaping
	// every '<' only affects commit-derived text.
	const notes = notesRaw.toString("utf8").replaceAll("<", "&lt;").trim();
	if (!notes) throw new Error("Release notes are empty.");
	return { files, notes };
}

/**
 * Whether a commit is the bot's generated release commit for `version` over
 * exactly the version files.
 * @param {any} commit A repos.getCommit response body.
 * @param {{ plugin: string; version: string; botEmail: string; files: string[] }} expected
 */
function isGeneratedReleaseCommit(commit, expected) {
	const files = commit.files || [];
	return (
		commit.parents.length === 1 &&
		commit.commit.message.trim() ===
			releaseCommitMessage(expected.plugin, expected.version, commit.parents[0].sha) &&
		commit.commit.author.email === expected.botEmail &&
		files.every((/** @type {any} */ file) => file.status === "modified") &&
		JSON.stringify(files.map((/** @type {any} */ file) => file.filename).sort()) ===
			JSON.stringify([...expected.files].sort())
	);
}

/** @param {string} plugin @param {string} version @param {string} baseSha @param {string} defaultBranch @param {string} notes */
function releasePrBody(plugin, version, baseSha, defaultBranch, notes) {
	let bodyNotes = notes;
	if (bodyNotes.length > MAX_NOTES_LENGTH) {
		const cut = bodyNotes.lastIndexOf("\n", MAX_NOTES_LENGTH);
		bodyNotes =
			`${bodyNotes.slice(0, cut > 0 ? cut : MAX_NOTES_LENGTH)}\n\n` +
			"_Notes truncated; the published GitHub release carries the full notes._";
	}
	return [
		`Prepare ${plugin} ${version} from tested ${defaultBranch} commit \`${baseSha}\`.`,
		"",
		bodyNotes,
		"",
		"This machine-generated PR changes only the synchronized version files.",
		"Merge it manually after the required checks pass.",
		"",
		releasePrMarker(plugin, version, baseSha),
	].join("\n");
}

/**
 * Creates or refreshes the standing release PR for the planned version as the
 * release-bot App, then closes generated PRs for versions the plan superseded.
 * @param {{
 *   github: GitHub; repo: Repo; core: any; root: string;
 *   inputs: {
 *     baseSha: string; version: string; notesSha256: string; pluginName: string; defaultBranch: string;
 *     packageManager: string; appSlug: string; expectedAppSlug: string;
 *   };
 * }} options
 */
export async function openReleasePr({ github, repo, core, root, inputs }) {
	const plugin = assertPluginName(inputs.pluginName);
	const baseSha = assertCommitSha(inputs.baseSha, "Base SHA");
	const version = assertReleaseVersion(inputs.version);
	const { defaultBranch } = inputs;
	if (inputs.appSlug !== inputs.expectedAppSlug) {
		throw new Error(
			`Minted App slug ${inputs.appSlug} does not match release-bot-app-slug ${inputs.expectedAppSlug}.`,
		);
	}
	const expectedFiles = resolveReleaseConfig({ packageManager: inputs.packageManager }).files;
	const { files, notes } = readVersionFilesArtifact(root, {
		baseSha, files: expectedFiles, notesSha256: inputs.notesSha256, version,
	});

	const botLogin = `${inputs.appSlug}[bot]`;
	const { data: botUser } = await github.rest.users.getByUsername({ username: botLogin });
	const botEmail = `${botUser.id}+${botLogin}@users.noreply.github.com`;
	const generated = (/** @type {string} */ forVersion) => ({
		botEmail, files: expectedFiles, plugin, version: forVersion,
	});

	const branchSha = await getBranchSha(github, repo, defaultBranch);
	if (branchSha !== baseSha) {
		throw new Error(`${defaultBranch} moved from ${baseSha} to ${branchSha}; rerun release planning.`);
	}
	await assertBranchNamespaceFree(github, repo, "release", "rerun release preparation");

	const { data: baseCommit } = await github.rest.git.getCommit({ ...repo, commit_sha: baseSha });
	const treeItems = [];
	for (const file of files) {
		const { data: blob } = await github.rest.git.createBlob({
			...repo, content: file.contents.toString("base64"), encoding: "base64",
		});
		treeItems.push({ path: file.name, mode: "100644", type: "blob", sha: blob.sha });
	}
	const { data: tree } = await github.rest.git.createTree({
		...repo, base_tree: baseCommit.tree.sha, tree: treeItems,
	});
	const title = releaseTitle(version);
	const { data: commit } = await github.rest.git.createCommit({
		...repo,
		message: releaseCommitMessage(plugin, version, baseSha),
		tree: tree.sha,
		parents: [baseSha],
		author: { name: botLogin, email: botEmail },
		committer: { name: botLogin, email: botEmail },
	});

	const branch = releaseBranch(version);
	const ref = `heads/${branch}`;
	const existingRef = await getRef(github, repo, ref);
	const openPulls = await github.paginate(github.rest.pulls.list, {
		...repo, state: "open", head: `${repo.owner}:${branch}`, per_page: 100,
	});
	if (openPulls.length > 1) throw new Error(`Multiple open PRs exist for ${branch}.`);
	let pullToUpdate = openPulls[0];
	let branchExists = Boolean(existingRef);
	if (existingRef) {
		const { data: existingCommit } = await github.rest.repos.getCommit({ ...repo, ref: existingRef.sha });
		if (!isGeneratedReleaseCommit(existingCommit, generated(version))) {
			throw new Error(`Refusing to overwrite non-generated branch ${branch}.`);
		}
		if (!pullToUpdate) {
			const closedPulls = await github.paginate(github.rest.pulls.list, {
				...repo, state: "closed", head: `${repo.owner}:${branch}`, per_page: 100,
			});
			const matching = closedPulls.filter((/** @type {any} */ pull) => pull.head.sha === existingRef.sha);
			if (matching.length > 1) throw new Error(`Release branch ${branch} has multiple matching closed PRs.`);
			if (matching[0]) {
				const { data: closed } = await github.rest.pulls.get({ ...repo, pull_number: matching[0].number });
				if (closed.merged) throw new Error(`Refusing to reuse merged release branch ${branch}.`);
				pullToUpdate = closed;
			}
		}
		if (pullToUpdate) {
			if (
				pullToUpdate.user?.login !== botLogin ||
				pullToUpdate.base.ref !== defaultBranch ||
				pullToUpdate.head.repo?.full_name !== `${repo.owner}/${repo.repo}` ||
				pullToUpdate.head.ref !== branch ||
				pullToUpdate.head.sha !== existingRef.sha
			) {
				throw new Error(`Refusing to overwrite release branch ${branch} without exact PR provenance.`);
			}
			if (pullToUpdate.state === "closed") {
				await github.rest.git.deleteRef({ ...repo, ref });
				branchExists = false;
				pullToUpdate = undefined;
			} else if (!pullToUpdate.draft) {
				await github.graphql(
					`mutation ConvertReleasePrToDraft($id: ID!) {
						convertPullRequestToDraft(input: { pullRequestId: $id }) {
							pullRequest { isDraft }
						}
					}`,
					{ id: pullToUpdate.node_id },
				);
			}
		}
		if (branchExists) {
			await github.rest.git.updateRef({ ...repo, ref, sha: commit.sha, force: true });
		}
	}
	if (!branchExists) {
		await github.rest.git.createRef({ ...repo, ref: `refs/${ref}`, sha: commit.sha });
	}

	const body = releasePrBody(plugin, version, baseSha, defaultBranch, notes);
	const { data: pull } = pullToUpdate
		? await github.rest.pulls.update({ ...repo, pull_number: pullToUpdate.number, base: defaultBranch, title, body })
		: await github.rest.pulls.create({ ...repo, base: defaultBranch, head: branch, title, body, draft: true });
	core.notice(`Release PR #${pull.number}: ${pull.html_url}`);

	// A version bump while a release PR stands (a fix-series PR is open, then a
	// feat lands and the plan becomes the next minor) moves the standing PR to a
	// new release/<version> branch. The old-version PR can never merge again -
	// its recorded base is no longer the branch head - so close it to keep
	// exactly one standing release PR.
	const openReleasePulls = await github.paginate(github.rest.pulls.list, {
		...repo, state: "open", base: defaultBranch, per_page: 100,
	});
	for (const stale of openReleasePulls) {
		const staleVersion = releaseBranchVersion(stale.head.ref);
		if (stale.number === pull.number || !staleVersion) continue;
		if (
			stale.user?.login !== botLogin ||
			stale.head.repo?.full_name !== `${repo.owner}/${repo.repo}` ||
			releasePrMarkerBases(plugin, staleVersion, stale.body || "").length === 0
		) {
			core.warning(
				`Leaving PR #${stale.number} open: it uses the release branch namespace but is not a generated release PR.`,
			);
			continue;
		}
		const { data: staleCommit } = await github.rest.repos.getCommit({ ...repo, ref: stale.head.sha });
		if (!isGeneratedReleaseCommit(staleCommit, generated(staleVersion))) {
			throw new Error(
				`Refusing to supersede PR #${stale.number}: branch ${stale.head.ref} is not machine-generated. ` +
					"Triage it manually, then rerun release preparation.",
			);
		}
		await github.rest.issues.createComment({
			...repo,
			issue_number: stale.number,
			body:
				`Superseded by release PR #${pull.number}: the release plan for the current ` +
				`${defaultBranch} head is version ${version}, not ${staleVersion}.`,
		});
		await github.rest.pulls.update({ ...repo, pull_number: stale.number, state: "closed" });
		await github.rest.git.deleteRef({ ...repo, ref: `heads/${stale.head.ref}` });
		core.notice(`Closed superseded release PR #${stale.number} (${staleVersion}) and deleted ${stale.head.ref}.`);
	}
	return { number: pull.number };
}
