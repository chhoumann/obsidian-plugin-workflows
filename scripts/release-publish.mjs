// Stage 3 tag and publish jobs of release.yml: register the verified tag, then
// upload, verify and publish the GitHub release from the attested payload.

import crypto from "node:crypto";
import {
	assertCommitSha,
	assertReleaseVersion,
	compareVersions,
	isReleaseVersion,
	recoveryBranch,
	resolveReleaseConfig,
	verifyReleasePayload,
} from "./release-contract.mjs";
import { clock, getRef, resolveTagCommit, retryRead } from "./release-github.mjs";

/**
 * @typedef {import("./release-github.mjs").GitHub} GitHub
 * @typedef {import("./release-github.mjs").Repo} Repo
 * @typedef {import("./release-contract.mjs").ReleaseIdentity} ReleaseIdentity
 */

/** @param {GitHub} github @param {Repo} repo @param {string} version */
async function assertNoHigherStableTag(github, repo, version) {
	const refs = await retryRead(() =>
		github.paginate(github.rest.git.listMatchingRefs, { ...repo, ref: "tags/", per_page: 100 }),
	);
	const higher = refs
		.map((/** @type {{ ref: string }} */ reference) => reference.ref.replace("refs/tags/", ""))
		.filter(isReleaseVersion)
		.find((/** @type {string} */ tag) => compareVersions(tag, version) > 0);
	if (higher) throw new Error(`Higher stable tag ${higher} appeared before release ${version}.`);
}

/**
 * Creates the version tag at the release commit, or accepts an existing tag
 * that already points there. A stable tag above this version means a newer
 * release overtook this one, so the run stops before and after tagging.
 * @param {{ github: GitHub; repo: Repo; core: any; releaseSha: string; version: string }} options
 */
export async function registerReleaseTag({ github, repo, core, releaseSha, version }) {
	assertCommitSha(releaseSha, "Release SHA");
	assertReleaseVersion(version);
	await assertNoHigherStableTag(github, repo, version);
	let tagSha = await resolveTagCommit(github, repo, version);
	if (!tagSha) {
		try {
			await github.rest.git.createRef({ ...repo, ref: `refs/tags/${version}`, sha: releaseSha });
		} catch (error) {
			// 422: a concurrent run created it first. The verify below decides.
			if (/** @type {{ status?: number }} */ (error)?.status !== 422) throw error;
		}
		// The read-after-write can lag replication (seen on 2 of the first 3
		// production releases), so poll for up to 20 seconds before declaring
		// the tag wrong.
		tagSha = await resolveTagCommit(github, repo, version);
		for (let attempt = 0; !tagSha && attempt < 10; attempt += 1) {
			await clock.sleep(2000);
			tagSha = await resolveTagCommit(github, repo, version);
		}
	}
	if (tagSha !== releaseSha) throw new Error(`Tag ${version} points to ${tagSha}, expected ${releaseSha}.`);
	await assertNoHigherStableTag(github, repo, version);
	core.notice(`Release tag ${version} targets verified commit ${releaseSha}.`);
}

/** @param {string} name */
function contentType(name) {
	if (name.endsWith(".json")) return "application/json";
	if (name.endsWith(".css")) return "text/css";
	return "text/javascript";
}

/** @param {unknown} data The body of an octet-stream download. */
function downloadedBytes(data) {
	if (Buffer.isBuffer(data)) return data;
	if (data instanceof ArrayBuffer) return Buffer.from(data);
	if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	return Buffer.from(/** @type {string} */ (data));
}

/**
 * Publishes the verified payload as the GitHub release for its version, or
 * verifies byte-for-byte that an earlier run already did. Every remote asset is
 * downloaded and re-hashed before and after publication.
 * @param {{
 *   github: GitHub; repo: Repo; core: any; root: string; identity: ReleaseIdentity;
 *   manifestId: string; assets: string[];
 * }} options
 */
export async function publishRelease({ github, repo, core, root, identity, manifestId, assets: assetNames }) {
	const payload = verifyReleasePayload({
		config: resolveReleaseConfig({ assets: assetNames }),
		identity,
		manifestId,
		root,
	});
	const { notes } = payload;
	const { releaseSha, version } = identity;
	const expectedNames = [...payload.assets.keys()].sort();

	const assertTag = async (/** @type {string} */ message) => {
		if ((await resolveTagCommit(github, repo, version)) !== releaseSha) throw new Error(message);
	};

	/** @param {number} releaseId */
	async function verifyRemoteAssets(releaseId) {
		const remoteAssets = await retryRead(() =>
			github.paginate(github.rest.repos.listReleaseAssets, { ...repo, release_id: releaseId, per_page: 100 }),
		);
		const names = remoteAssets.map((/** @type {{ name: string }} */ asset) => asset.name).sort();
		if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
			throw new Error("GitHub release contains unexpected or missing assets.");
		}
		for (const remote of remoteAssets) {
			const expected = payload.assets.get(remote.name);
			if (!expected || remote.size !== expected.size) {
				throw new Error(`GitHub release asset size mismatch: ${remote.name}`);
			}
			if (remote.digest && remote.digest !== `sha256:${expected.sha256}`) {
				throw new Error(`GitHub release asset API digest mismatch: ${remote.name}`);
			}
			const response = await retryRead(() =>
				github.request("GET /repos/{owner}/{repo}/releases/assets/{asset_id}", {
					...repo, asset_id: remote.id, headers: { accept: "application/octet-stream" },
				}),
			);
			const digest = crypto.createHash("sha256").update(downloadedBytes(response.data)).digest("hex");
			if (digest !== expected.sha256) {
				throw new Error(`Downloaded GitHub release asset digest mismatch: ${remote.name}`);
			}
		}
	}

	// Publication is eventually consistent; 30 one-second polls cover the
	// convergence GitHub shows in practice.
	/** @param {number} releaseId @param {boolean} draft @param {string} failure */
	async function waitForRelease(releaseId, draft, failure) {
		for (let attempt = 0; attempt < 30; attempt += 1) {
			const { data } = await retryRead(() => github.rest.repos.getRelease({ ...repo, release_id: releaseId }));
			if (data.draft === draft && data.tag_name === version) return data;
			if (attempt < 29) await clock.sleep(1000);
		}
		throw new Error(failure);
	}

	async function removeRecoveryBranch() {
		const ref = `heads/${recoveryBranch(version)}`;
		const branch = await getRef(github, repo, ref);
		if (!branch) return;
		if (branch.sha !== releaseSha) {
			throw new Error(`Recovery branch points to ${branch.sha}, expected ${releaseSha}.`);
		}
		await github.rest.git.deleteRef({ ...repo, ref });
	}

	const releaseFields = { tag_name: version, target_commitish: releaseSha, name: version, body: notes, prerelease: false };
	await assertTag(`Tag ${version} does not point to ${releaseSha}.`);
	const releases = await retryRead(() => github.paginate(github.rest.repos.listReleases, { ...repo, per_page: 100 }));
	const matches = releases.filter((/** @type {any} */ release) => release.tag_name === version);
	if (matches.length > 1) throw new Error(`Multiple releases use tag ${version}.`);
	// This job creates the release with the default GITHUB_TOKEN, so its author
	// stays github-actions[bot], not the release App bot. GitHub detaches a
	// draft from a tag that was deleted and renames it untagged-*.
	const recoverableDrafts = releases.filter(
		(/** @type {any} */ release) =>
			release.draft &&
			/^untagged-[0-9a-f-]+$/.test(release.tag_name) &&
			release.name === version &&
			release.target_commitish === releaseSha &&
			release.body === notes &&
			!release.prerelease &&
			release.author?.login === "github-actions[bot]",
	);
	if (recoverableDrafts.length > 1 || (matches.length === 1 && recoverableDrafts.length)) {
		throw new Error(`Multiple release records could represent ${version}.`);
	}
	let release = matches[0];
	if (!release && recoverableDrafts.length === 1) {
		release = recoverableDrafts[0];
		await verifyRemoteAssets(release.id);
		await github.rest.repos.updateRelease({ ...repo, release_id: release.id, ...releaseFields, draft: true });
		release = await waitForRelease(release.id, true, `GitHub did not restore draft release ${version} to its tag.`);
		core.notice(`Restored exact orphaned draft release ${version} to its durable tag.`);
	}
	if (!release) {
		({ data: release } = await github.rest.repos.createRelease({ ...repo, ...releaseFields, draft: true }));
	}
	await assertTag(`Release tag ${version} does not resolve to ${releaseSha}.`);

	if (!release.draft) {
		if (release.name !== version || release.body !== notes || release.prerelease) {
			throw new Error(`Published release ${version} metadata does not match.`);
		}
		await verifyRemoteAssets(release.id);
		await assertTag(`Published release tag ${version} changed during verification.`);
		await removeRecoveryBranch();
		core.notice(`Release ${version} was already published and verifies exactly.`);
		return { published: false };
	}

	({ data: release } = await github.rest.repos.updateRelease({
		...repo, release_id: release.id, ...releaseFields, draft: true,
	}));
	const existingAssets = await retryRead(() =>
		github.paginate(github.rest.repos.listReleaseAssets, { ...repo, release_id: release.id, per_page: 100 }),
	);
	for (const asset of existingAssets) {
		await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: asset.id });
	}
	for (const [name, asset] of payload.assets) {
		await github.rest.repos.uploadReleaseAsset({
			...repo,
			release_id: release.id,
			name,
			headers: { "content-type": contentType(name), "content-length": asset.size },
			data: asset.contents,
		});
	}
	await verifyRemoteAssets(release.id);
	await assertTag(`Release tag ${version} changed before publication.`);
	await github.rest.repos.updateRelease({
		...repo, release_id: release.id, ...releaseFields, draft: false, make_latest: "true",
	});
	release = await waitForRelease(release.id, false, `GitHub did not converge release ${version} to published state.`);
	await assertTag(`Release tag ${version} changed during publication.`);
	await verifyRemoteAssets(release.id);

	// All mutable release inputs were verified before publication. Do not demote
	// a published release on a later verification failure: GitHub detaches its
	// tag and renames the draft to untagged-*. A recovery run instead
	// revalidates the public release exactly and finishes only when the tag and
	// downloaded asset digests still match.
	await removeRecoveryBranch();
	core.notice(`Published and verified ${manifestId} ${version} at ${releaseSha}.`);
	return { published: true };
}
