// GitHub API primitives shared by the release workflows' github-script steps.
// Every function takes the Octokit client github-script provides and the
// `context.repo` pair, so tests drive them with a fake client.

/**
 * @typedef {{ owner: string; repo: string }} Repo
 * @typedef {any} GitHub An Octokit client (github-script's `github`).
 */

// Tests replace sleep so retries and replication waits run instantly.
export const clock = {
	/** @param {number} ms */
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Bounded retry for read-only calls: a transient 5xx must not strand a release
 * the maintainer already merged. Four attempts with 1, 2 and 3 second pauses
 * ride out a short API incident. Writes are never retried.
 * @template T
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
export async function retryRead(read) {
	let lastError;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		try {
			return await read();
		} catch (error) {
			const status = /** @type {{ status?: number }} */ (error)?.status ?? 0;
			if (status < 500 || status > 599) throw error;
			lastError = error;
			if (attempt < 3) await clock.sleep(1000 * (attempt + 1));
		}
	}
	throw lastError;
}

/**
 * @param {GitHub} github @param {Repo} repo
 * @param {string} ref A ref without the refs/ prefix, e.g. heads/master.
 * @returns {Promise<{ type: string; sha: string } | null>} The ref's object, or null when it does not exist.
 */
export async function getRef(github, repo, ref) {
	try {
		const { data } = await retryRead(() => github.rest.git.getRef({ ...repo, ref }));
		return data.object;
	} catch (error) {
		if (/** @type {{ status?: number }} */ (error)?.status === 404) return null;
		throw error;
	}
}

/** @param {GitHub} github @param {Repo} repo @param {string} branch */
export async function getBranchSha(github, repo, branch) {
	const object = await getRef(github, repo, `heads/${branch}`);
	if (!object) throw new Error(`Branch ${branch} does not exist.`);
	return object.sha;
}

/**
 * Peels a tag (lightweight or annotated) to its commit. GitHub rejects tag
 * chains deeper than a handful of objects, so five levels is ample.
 * @param {GitHub} github @param {Repo} repo @param {string} tag
 * @returns {Promise<string | null>} The commit SHA, or null when the tag does not exist.
 */
export async function resolveTagCommit(github, repo, tag) {
	let object = await getRef(github, repo, `tags/${tag}`);
	if (!object) return null;
	for (let depth = 0; object.type === "tag" && depth < 5; depth += 1) {
		const tagSha = object.sha;
		const { data } = await retryRead(() => github.rest.git.getTag({ ...repo, tag_sha: tagSha }));
		object = data.object;
	}
	if (object.type !== "commit") throw new Error(`Tag ${tag} does not resolve to a commit.`);
	return object.sha;
}

/**
 * Fails when `ancestor` is not reachable from `head`. Used to bind a release
 * commit to the protected default branch, and a previous tag to the base.
 * @param {GitHub} github @param {Repo} repo
 * @param {string} ancestor @param {string} head @param {string} message
 */
export async function assertAncestor(github, repo, ancestor, head, message) {
	const { data } = await retryRead(() =>
		github.rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${ancestor}...${head}` }),
	);
	if (!["ahead", "identical"].includes(data.status) || data.merge_base_commit?.sha !== ancestor) {
		throw new Error(message);
	}
}

/**
 * git cannot hold refs/heads/<name> and refs/heads/<name>/* at once, so a stray
 * branch literally named after a branch namespace makes every createRef in it
 * fail with an opaque 422. Preflight that into an actionable error.
 * @param {GitHub} github @param {Repo} repo @param {string} name @param {string} remedy
 */
export async function assertBranchNamespaceFree(github, repo, name, remedy) {
	const refs = await retryRead(() =>
		github.paginate(github.rest.git.listMatchingRefs, { ...repo, ref: `heads/${name}`, per_page: 100 }),
	);
	if (refs.some((/** @type {{ ref: string }} */ reference) => reference.ref === `refs/heads/${name}`)) {
		throw new Error(
			`A branch named '${name}' exists and blocks creation of ${name}/<version> branches. ` +
				`Delete or rename that branch, then ${remedy}.`,
		);
	}
}
