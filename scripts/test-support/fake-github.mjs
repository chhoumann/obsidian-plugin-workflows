// An in-memory GitHub for the release modules' tests: refs, commits, PRs,
// contents and releases, with just enough of the REST surface the toolkit
// calls. Every call is logged, and failures can be injected per method.

import crypto from "node:crypto";

export const OWNER = "chhoumann";
export const REPO = "notetweet_obsidian";

/** @param {number} status @param {string} [message] */
export function httpError(status, message = `HTTP ${status}`) {
	return Object.assign(new Error(message), { status });
}

/** @param {string} seed */
export function sha(seed) {
	return crypto.createHash("sha1").update(seed).digest("hex");
}

export class FakeGitHub {
	constructor() {
		this.repo = { owner: OWNER, repo: REPO };
		/** @type {Map<string, { type: string; sha: string }>} refs without the refs/ prefix */
		this.refs = new Map();
		/** @type {Map<string, { type: string; sha: string }>} annotated tag object -> target */
		this.tagObjects = new Map();
		/** @type {Map<string, { parents: string[]; message: string; tree: string }>} */
		this.commits = new Map();
		/** @type {Map<number, any>} */
		this.pulls = new Map();
		/** @type {Map<number, string[]>} */
		this.pullFiles = new Map();
		/** @type {Map<string, string>} `${commit}:${path}` -> file text */
		this.contents = new Map();
		/** @type {any[]} */
		this.releases = [];
		/** @type {Map<number, Array<{ id: number; name: string; size: number; digest?: string; data: Buffer }>>} */
		this.assets = new Map();
		/** @type {Array<[string, any]>} */
		this.calls = [];
		/** @type {Map<string, number[]>} method -> statuses to throw on its next calls */
		this.failures = new Map();
		this.nextId = 100;
		this.notices = [];
		this.warnings = [];
		this.outputs = {};
		this.core = {
			notice: (/** @type {string} */ message) => this.notices.push(message),
			warning: (/** @type {string} */ message) => this.warnings.push(message),
			setOutput: (/** @type {string} */ name, /** @type {string} */ value) => {
				this.outputs[name] = value;
			},
		};
		this.rest = this.#restApi();
	}

	/** @param {string} method @param {number[]} statuses */
	failNext(method, ...statuses) {
		this.failures.set(method, [...(this.failures.get(method) ?? []), ...statuses]);
	}

	/** Names of the calls made, in order. */
	callNames() {
		return this.calls.map(([name]) => name);
	}

	/** @param {string} prefix */
	writes(prefix = "") {
		const reads = /\.(get|list|compare)|^request GET /;
		return this.callNames().filter((name) => !reads.test(name) && name.startsWith(prefix));
	}

	/**
	 * @param {string} message @param {string[]} parents
	 * @param {string} [tree] @returns {string} The new commit SHA.
	 */
	commit(message, parents, tree = sha(`tree:${message}:${parents.join()}`)) {
		const commitSha = sha(`commit:${message}:${parents.join()}:${tree}`);
		this.commits.set(commitSha, { message, parents, tree });
		return commitSha;
	}

	/** @param {string} ancestor @param {string} head */
	isAncestor(ancestor, head) {
		const queue = [head];
		const seen = new Set();
		while (queue.length) {
			const current = /** @type {string} */ (queue.shift());
			if (current === ancestor) return true;
			if (seen.has(current)) continue;
			seen.add(current);
			queue.push(...(this.commits.get(current)?.parents ?? []));
		}
		return false;
	}

	/** @param {string} name @param {any} params @param {() => any} impl */
	async #call(name, params, impl) {
		this.calls.push([name, params]);
		const pending = this.failures.get(name);
		if (pending?.length) throw httpError(/** @type {number} */ (pending.shift()));
		return impl();
	}

	/** @param {string} ref */
	#ref(ref) {
		const object = this.refs.get(ref);
		if (!object) throw httpError(404, `Not Found: ${ref}`);
		return object;
	}

	#restApi() {
		const call = this.#call.bind(this);
		const pullOrThrow = (/** @type {number} */ number) => {
			const pull = this.pulls.get(number);
			if (!pull) throw httpError(404);
			return pull;
		};
		const releaseOrThrow = (/** @type {number} */ id) => {
			const release = this.releases.find((candidate) => candidate.id === id);
			if (!release) throw httpError(404);
			return release;
		};
		return {
			pulls: {
				get: (/** @type {any} */ p) => call("pulls.get", p, () => ({ data: structuredClone(pullOrThrow(p.pull_number)) })),
				listFiles: (/** @type {any} */ p) =>
					call("pulls.listFiles", p, () => ({
						data: (this.pullFiles.get(p.pull_number) ?? []).map((filename) => ({ filename })),
					})),
			},
			git: {
				getRef: (/** @type {any} */ p) => call("git.getRef", p, () => ({ data: { object: { ...this.#ref(p.ref) } } })),
				getTag: (/** @type {any} */ p) =>
					call("git.getTag", p, () => {
						const object = this.tagObjects.get(p.tag_sha);
						if (!object) throw httpError(404);
						return { data: { object: { ...object } } };
					}),
				getCommit: (/** @type {any} */ p) =>
					call("git.getCommit", p, () => {
						const commit = this.commits.get(p.commit_sha);
						if (!commit) throw httpError(404);
						return {
							data: {
								message: commit.message,
								parents: commit.parents.map((parent) => ({ sha: parent })),
								tree: { sha: commit.tree },
							},
						};
					}),
				listMatchingRefs: (/** @type {any} */ p) =>
					call("git.listMatchingRefs", p, () => ({
						data: [...this.refs.keys()].filter((ref) => ref.startsWith(p.ref)).map((ref) => ({ ref: `refs/${ref}` })),
					})),
				createRef: (/** @type {any} */ p) =>
					call("git.createRef", p, () => {
						const ref = p.ref.replace(/^refs\//, "");
						if (this.refs.has(ref)) throw httpError(422, "Reference already exists");
						this.refs.set(ref, { type: "commit", sha: p.sha });
						return { data: {} };
					}),
				deleteRef: (/** @type {any} */ p) =>
					call("git.deleteRef", p, () => {
						this.#ref(p.ref);
						this.refs.delete(p.ref);
						return { data: {} };
					}),
			},
			repos: {
				compareCommitsWithBasehead: (/** @type {any} */ p) =>
					call("repos.compareCommitsWithBasehead", p, () => {
						const [base, head] = p.basehead.split("...");
						if (base === head) return { data: { status: "identical", merge_base_commit: { sha: base } } };
						if (this.isAncestor(base, head)) return { data: { status: "ahead", merge_base_commit: { sha: base } } };
						return { data: { status: "diverged", merge_base_commit: { sha: sha("unrelated") } } };
					}),
				getContent: (/** @type {any} */ p) =>
					call("repos.getContent", p, () => {
						const text = this.contents.get(`${p.ref}:${p.path}`);
						if (text === undefined) throw httpError(404);
						return { data: { type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") } };
					}),
				listReleases: (/** @type {any} */ p) => call("repos.listReleases", p, () => ({ data: structuredClone(this.releases) })),
				getRelease: (/** @type {any} */ p) =>
					call("repos.getRelease", p, () => ({ data: structuredClone(releaseOrThrow(p.release_id)) })),
				createRelease: (/** @type {any} */ p) =>
					call("repos.createRelease", p, () => {
						const { owner, repo, ...fields } = p;
						const release = { id: (this.nextId += 1), author: { login: "github-actions[bot]" }, ...fields };
						this.releases.push(release);
						this.assets.set(release.id, []);
						return { data: structuredClone(release) };
					}),
				updateRelease: (/** @type {any} */ p) =>
					call("repos.updateRelease", p, () => {
						const { owner, repo, release_id: id, make_latest: _, ...fields } = p;
						const release = releaseOrThrow(id);
						Object.assign(release, fields);
						return { data: structuredClone(release) };
					}),
				listReleaseAssets: (/** @type {any} */ p) =>
					call("repos.listReleaseAssets", p, () => ({
						data: (this.assets.get(p.release_id) ?? []).map(({ data, ...asset }) => ({ ...asset })),
					})),
				deleteReleaseAsset: (/** @type {any} */ p) =>
					call("repos.deleteReleaseAsset", p, () => {
						for (const [id, list] of this.assets) {
							this.assets.set(id, list.filter((asset) => asset.id !== p.asset_id));
						}
						return { data: {} };
					}),
				uploadReleaseAsset: (/** @type {any} */ p) =>
					call("repos.uploadReleaseAsset", p, () => {
						const data = Buffer.from(p.data);
						const digest = `sha256:${crypto.createHash("sha256").update(data).digest("hex")}`;
						const asset = { id: (this.nextId += 1), name: p.name, size: data.byteLength, digest, data };
						this.assets.get(p.release_id)?.push(asset);
						return { data: { id: asset.id } };
					}),
			},
			actions: {
				createWorkflowDispatch: (/** @type {any} */ p) => call("actions.createWorkflowDispatch", p, () => ({ data: {} })),
			},
		};
	}

	/** @param {any} fn @param {any} params */
	paginate = async (fn, params) => (await fn(params)).data;

	/** @param {string} route @param {any} params */
	request = (route, params) =>
		this.#call(`request ${route}`, params, () => {
			for (const list of this.assets.values()) {
				const asset = list.find((candidate) => candidate.id === params.asset_id);
				if (asset) return { data: new Uint8Array(asset.data).buffer };
			}
			throw httpError(404);
		});
}
