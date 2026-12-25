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
 * Pauses that start at one second and double. Doubling needs no attempt or
 * delay cap: the next pause is never much longer than the wait so far, and
 * cancelling the job ends the process.
 * @returns {(reason: string, minimumMs?: number) => Promise<void>}
 */
function backoff() {
	let delay = 1000;
	return async (reason, minimumMs = 0) => {
		const ms = Math.max(delay, minimumMs);
		console.log(`${reason}; checking again in ${ms / 1000}s.`);
		await clock.sleep(ms);
		delay *= 2;
	};
}

/**
 * The delay a Retry-After header asks for, in either of its two HTTP forms.
 * @param {string | number} value Seconds or an HTTP date.
 */
function retryAfterMs(value) {
	const seconds = Number(value);
	return (Number.isNaN(seconds) ? Date.parse(String(value)) - Date.now() : seconds * 1000) || 0;
}

/**
 * Retries a read until it succeeds: a transient 5xx must not strand a release
 * the maintainer already merged. A rate-limited response that carries
 * Retry-After is retried too. Any other failure is final, and writes are never
 * retried.
 * @template T
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
export async function retryRead(read) {
	const pause = backoff();
	for (;;) {
		try {
			return await read();
		} catch (error) {
			const { status = 0, response } = /** @type {any} */ (error) ?? {};
			const retryAfter = response?.headers?.["retry-after"];
			if (status < 500 && retryAfter === undefined) throw error;
			await pause(`GitHub answered a read with ${status}`, retryAfter === undefined ? 0 : retryAfterMs(retryAfter));
		}
	}
}

/**
 * Reads until GitHub's replicas show a write that already succeeded. `read`
 * throws when the state can no longer converge.
 * @template T
 * @param {string} what @param {() => Promise<T>} read @param {(value: T) => boolean} converged
 * @returns {Promise<T>}
 */
export async function waitFor(what, read, converged) {
	const pause = backoff();
	for (;;) {
		const value = await read();
		if (converged(value)) return value;
		await pause(`Waiting for ${what}`);
	}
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
