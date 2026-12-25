import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { assertCurrentReleasePublished, openReleasePr, resolveTargetSha } from "./release-prepare.mjs";

// Drives the standing-release-PR lifecycle (create, refresh, supersede) of the
// open-pr job against a mocked GitHub API.

const OWNER = "chhoumann";
const REPO = "notetweet_obsidian";
const PLUGIN = "notetweet";
const APP_SLUG = "notetweet-release-bot";
const BOT_LOGIN = `${APP_SLUG}[bot]`;
const BOT_ID = 111;
const BOT_EMAIL = `${BOT_ID}+${BOT_LOGIN}@users.noreply.github.com`;
const DEFAULT_BRANCH = "master";
const RELEASE_FILES = ["package.json", "package-lock.json", "manifest.json", "versions.json"];
const MASTER_SHA = "a".repeat(40);
const STALE_BASE_SHA = "d".repeat(40);
const STALE_HEAD_SHA = "c".repeat(40);
const INJECTED_MARKER = `<!-- ${PLUGIN}-release-pr schema=1 version=0.7.0 base=${"b".repeat(40)} -->`;
const NOTES = [
	"## [0.7.0](https://example.test/compare/0.6.7...0.7.0) (2026-07-13)",
	"",
	"### Features",
	"",
	`* sneak ${INJECTED_MARKER} into a commit subject`,
	"* hide the boilerplate behind an unclosed <details><summary>changelog</summary>",
	"",
].join("\n");

const tempRoots = [];

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function writeArtifact(version, baseSha, notes) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "opw-open-pr-"));
	tempRoots.push(root);
	const dir = path.join(root, "release-version-files");
	await fs.mkdir(dir, { recursive: true });
	const entries = [];
	for (const name of RELEASE_FILES) {
		const contents = Buffer.from(`${name} for ${version}\n`);
		await fs.writeFile(path.join(dir, name), contents);
		entries.push({
			name,
			sha256: crypto.createHash("sha256").update(contents).digest("hex"),
			size: contents.byteLength,
		});
	}
	await fs.writeFile(
		path.join(dir, "release-version-files.json"),
		JSON.stringify({ schemaVersion: 1, version, baseSha, files: entries }),
	);
	await fs.writeFile(path.join(dir, "release-notes.md"), notes);
	return dir;
}

function generatedCommit(version, baseSha) {
	return {
		parents: [{ sha: baseSha }],
		commit: {
			message: `release(version): Release ${version}\n\n` +
				`${PLUGIN}-release-commit schema=1 version=${version} base=${baseSha}`,
			author: { email: BOT_EMAIL },
		},
		files: RELEASE_FILES.map((filename) => ({ filename, status: "modified" })),
	};
}

function botPull(number, version, headSha, baseSha, overrides = {}) {
	return {
		number,
		state: "open",
		draft: true,
		title: `release(version): Release ${version}`,
		body: `<!-- ${PLUGIN}-release-pr schema=1 version=${version} base=${baseSha} -->`,
		user: { login: BOT_LOGIN },
		base: { ref: DEFAULT_BRANCH },
		head: { ref: `release/${version}`, sha: headSha, repo: { full_name: `${OWNER}/${REPO}` } },
		...overrides,
	};
}

function createState({ branches = {}, pulls = [], commitDetails = {} } = {}) {
	return {
		branches: new Map(Object.entries(branches)),
		commitDetails: new Map(Object.entries(commitDetails)),
		pulls,
		comments: [],
		warnings: [],
		notices: [],
		log: [],
		nextPullNumber: Math.max(52, ...pulls.map((pull) => pull.number)),
		sequence: 0,
	};
}

function createGithub(state) {
	const stripHeads = (ref) => ref.replace(/^(refs\/)?heads\//, "");
	const rest = {
		users: {
			getByUsername: async ({ username }) => {
				assert.equal(username, BOT_LOGIN);
				return { data: { id: BOT_ID } };
			},
		},
		git: {
			getRef: async ({ ref }) => {
				const sha = state.branches.get(stripHeads(ref));
				if (!sha) {
					const error = new Error(`Not found: ${ref}`);
					error.status = 404;
					throw error;
				}
				return { data: { object: { sha } } };
			},
			listMatchingRefs: async ({ ref }) => {
				const prefix = stripHeads(ref);
				const matches = [...state.branches.keys()]
					.filter((name) => name === prefix || name.startsWith(`${prefix}/`))
					.map((name) => ({ ref: `refs/heads/${name}` }));
				return { data: matches };
			},
			getCommit: async () => ({ data: { tree: { sha: "base-tree" } } }),
			createBlob: async () => ({ data: { sha: `blob-${(state.sequence += 1)}` } }),
			createTree: async () => ({ data: { sha: `tree-${(state.sequence += 1)}` } }),
			createCommit: async () => ({ data: { sha: `${(state.sequence += 1)}`.padStart(40, "e") } }),
			createRef: async ({ ref, sha }) => {
				state.branches.set(stripHeads(ref), sha);
				state.log.push(["createRef", stripHeads(ref)]);
				return { data: {} };
			},
			updateRef: async ({ ref, sha }) => {
				state.branches.set(stripHeads(ref), sha);
				state.log.push(["updateRef", stripHeads(ref)]);
				return { data: {} };
			},
			deleteRef: async ({ ref }) => {
				state.branches.delete(stripHeads(ref));
				state.log.push(["deleteRef", stripHeads(ref)]);
				return { data: {} };
			},
		},
		repos: {
			getCommit: async ({ ref }) => {
				const details = state.commitDetails.get(ref);
				assert.ok(details, `no commit details fixture for ${ref}`);
				return { data: details };
			},
		},
		pulls: {
			list: async (params) => {
				let pulls = state.pulls.filter((pull) => pull.state === params.state);
				if (params.head) pulls = pulls.filter((pull) => `${OWNER}:${pull.head.ref}` === params.head);
				if (params.base) pulls = pulls.filter((pull) => pull.base.ref === params.base);
				return { data: pulls };
			},
			get: async ({ pull_number: pullNumber }) => (
				{ data: state.pulls.find((pull) => pull.number === pullNumber) }
			),
			update: async ({ pull_number: pullNumber, ...updates }) => {
				const pull = state.pulls.find((candidate) => candidate.number === pullNumber);
				assert.ok(pull, `no pull #${pullNumber}`);
				if (updates.base) pull.base = { ref: updates.base };
				for (const key of ["title", "body", "state"]) {
					if (updates[key] !== undefined) pull[key] = updates[key];
				}
				state.log.push(["pulls.update", pullNumber]);
				return { data: pull };
			},
			create: async ({ head, title, body }) => {
				const number = (state.nextPullNumber += 1);
				const pull = botPull(number, "", state.branches.get(head), "", {
					title,
					body,
					head: { ref: head, sha: state.branches.get(head), repo: { full_name: `${OWNER}/${REPO}` } },
					html_url: `https://example.test/pull/${number}`,
				});
				state.pulls.push(pull);
				state.log.push(["pulls.create", number, head]);
				return { data: pull };
			},
		},
		issues: {
			createComment: async ({ issue_number: issueNumber, body }) => {
				state.comments.push({ number: issueNumber, body });
				return { data: {} };
			},
		},
	};
	return {
		rest,
		paginate: async (fn, params) => (await fn(params)).data,
		graphql: async () => {
			state.log.push(["graphql"]);
			return {};
		},
	};
}

async function runOpenPrScript(state, { version, baseSha = MASTER_SHA, notes = NOTES, notesSha256 } = {}) {
	await openReleasePr({
		github: createGithub(state),
		repo: { owner: OWNER, repo: REPO },
		core: {
			notice: (message) => state.notices.push(message),
			warning: (message) => state.warnings.push(message),
		},
		root: await writeArtifact(version, baseSha, notes),
		inputs: {
			baseSha,
			version,
			notesSha256: notesSha256 ?? crypto.createHash("sha256").update(notes).digest("hex"),
			pluginName: PLUGIN,
			defaultBranch: DEFAULT_BRANCH,
			packageManager: "npm",
			appSlug: APP_SLUG,
			expectedAppSlug: APP_SLUG,
		},
	});
}

describe("openReleasePr", () => {
	it("opens a fresh release PR when none exists", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });

		await runOpenPrScript(state, { version: "0.7.0" });

		assert.equal(state.pulls.length, 1);
		assert.equal(state.pulls[0].head.ref, "release/0.7.0");
		assert.equal(state.pulls[0].state, "open");
		assert.ok(state.branches.has("release/0.7.0"));
		assert.deepEqual(state.comments, []);
	});

	it("embeds the sanitized release notes above a single provenance marker", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });

		await runOpenPrScript(state, { version: "0.7.0" });

		const body = state.pulls[0].body;
		assert.match(body, /^Prepare notetweet 0\.7\.0 from tested master commit `a{40}`\./);
		assert.ok(body.includes("### Features"), "release notes are missing from the body");
		const markers = body.match(new RegExp(`<!-- ${PLUGIN}-release-pr `, "g"));
		assert.equal(markers?.length, 1, "the body must contain exactly one marker-shaped comment");
		assert.ok(
			body.endsWith(`<!-- ${PLUGIN}-release-pr schema=1 version=0.7.0 base=${MASTER_SHA} -->`),
			"the provenance marker must close the body",
		);
		assert.ok(
			body.includes(`&lt;!-- ${PLUGIN}-release-pr schema=1 version=0.7.0 base=${"b".repeat(40)} -->`),
			"commit-derived HTML comment openers must be neutralized",
		);
		assert.ok(
			body.includes("&lt;details>&lt;summary>changelog&lt;/summary>"),
			"commit-derived HTML tags must be escaped",
		);
		const rawHtmlStart = body.indexOf("<", body.indexOf("\n"));
		assert.ok(
			body.slice(rawHtmlStart).startsWith(`<!-- ${PLUGIN}-release-pr `),
			"the provenance marker must be the only raw HTML after the intro line",
		);
	});

	async function bodyFor(notes) {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });
		await runOpenPrScript(state, { version: "0.7.0", notes });
		return state.pulls[0].body;
	}

	it("fills the PR body to exactly GitHub's 65,536 characters before truncating", async () => {
		const overhead = (await bodyFor("x")).length - 1;
		const notes = "* a\n".repeat(20000).slice(0, 65536 - overhead - 1);
		const full = await bodyFor(`${notes}x`);
		assert.equal(full.length, 65536);
		assert.ok(full.includes(`${notes}x`), "notes that fit must not be cut");

		const cut = await bodyFor(`${notes}xy`);
		assert.ok(cut.includes("_Notes truncated;"));
		assert.ok(cut.length <= 65536 && cut.length > 65536 - "* a\n".length, `cut body has ${cut.length} characters`);
	});

	it("truncates oversized notes at a line end, keeping the marker", async () => {
		const line = "* a fix line padded out to keep each entry realistic";
		const body = await bodyFor(`## 0.7.0\n\n${`${line}\n`.repeat(1500)}`);
		assert.ok(body.length <= 65536, `body length ${body.length} exceeds the GitHub limit`);
		assert.ok(body.includes(`${line}\n\n_Notes truncated;`), "the last entry kept must be whole");
		assert.ok(body.includes("_Notes truncated;"), "truncated bodies must say so");
		assert.ok(
			body.endsWith(`<!-- ${PLUGIN}-release-pr schema=1 version=0.7.0 base=${MASTER_SHA} -->`),
			"the provenance marker must survive truncation",
		);
	});

	it("rejects release notes whose digest does not match the plan output", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });

		await assert.rejects(
			runOpenPrScript(state, { version: "0.7.0", notesSha256: "0".repeat(64) }),
			/digest mismatch: release-notes\.md/,
		);

		assert.equal(state.pulls.length, 0);
		assert.ok(!state.branches.has("release/0.7.0"), "no branch may be created from tampered notes");
	});

	it("refreshes the standing PR in place when the version is unchanged", async () => {
		const headSha = "f".repeat(40);
		const state = createState({
			branches: { [DEFAULT_BRANCH]: MASTER_SHA, "release/0.7.0": headSha },
			pulls: [botPull(50, "0.7.0", headSha, STALE_BASE_SHA)],
			commitDetails: { [headSha]: generatedCommit("0.7.0", STALE_BASE_SHA) },
		});

		await runOpenPrScript(state, { version: "0.7.0" });

		assert.equal(state.pulls.length, 1);
		assert.equal(state.pulls[0].number, 50);
		assert.equal(state.pulls[0].state, "open");
		assert.ok(state.log.some(([action, ref]) => action === "updateRef" && ref === "release/0.7.0"));
		assert.ok(!state.log.some(([action]) => action === "pulls.create"));
		assert.deepEqual(state.comments, []);
	});

	for (const draft of [true, false]) {
		it(`keeps a ${draft ? "draft" : "ready"} PR and its edited title as they are on refresh`, async () => {
			const headSha = "f".repeat(40);
			const state = createState({
				branches: { [DEFAULT_BRANCH]: MASTER_SHA, "release/0.7.0": headSha },
				pulls: [botPull(50, "0.7.0", headSha, STALE_BASE_SHA, { draft, title: "Ship threads" })],
				commitDetails: { [headSha]: generatedCommit("0.7.0", STALE_BASE_SHA) },
			});

			await runOpenPrScript(state, { version: "0.7.0" });

			assert.deepEqual(state.log, [["updateRef", "release/0.7.0"], ["pulls.update", 50]]);
			assert.equal(state.pulls[0].draft, draft);
			assert.equal(state.pulls[0].title, "Ship threads");
			assert.ok(state.pulls[0].body.includes(`base=${MASTER_SHA} -->`), "the body must record the new base");
		});
	}

	it("closes the old-version release PR the new plan supersedes", async () => {
		const state = createState({
			branches: { [DEFAULT_BRANCH]: MASTER_SHA, "release/0.6.7": STALE_HEAD_SHA },
			pulls: [botPull(52, "0.6.7", STALE_HEAD_SHA, STALE_BASE_SHA)],
			commitDetails: { [STALE_HEAD_SHA]: generatedCommit("0.6.7", STALE_BASE_SHA) },
		});

		await runOpenPrScript(state, { version: "0.7.0" });

		const fresh = state.pulls.find((pull) => pull.head.ref === "release/0.7.0");
		const stale = state.pulls.find((pull) => pull.number === 52);
		assert.ok(fresh, "new release PR was not created");
		assert.equal(fresh.state, "open");
		assert.equal(stale.state, "closed");
		assert.equal(state.comments.length, 1);
		assert.equal(state.comments[0].number, 52);
		assert.match(state.comments[0].body, new RegExp(`Superseded by release PR #${fresh.number}`));
		assert.match(state.comments[0].body, /version 0\.7\.0, not 0\.6\.7/);
		assert.ok(!state.branches.has("release/0.6.7"), "superseded branch was not deleted");
		assert.ok(state.branches.has("release/0.7.0"));
	});

	it("leaves non-generated PRs in the release namespace open", async () => {
		const state = createState({
			branches: { [DEFAULT_BRANCH]: MASTER_SHA, "release/0.6.7": STALE_HEAD_SHA },
			pulls: [botPull(52, "0.6.7", STALE_HEAD_SHA, STALE_BASE_SHA, { user: { login: "chhoumann" } })],
		});

		await runOpenPrScript(state, { version: "0.7.0" });

		const stale = state.pulls.find((pull) => pull.number === 52);
		assert.equal(stale.state, "open");
		assert.ok(state.branches.has("release/0.6.7"));
		assert.deepEqual(state.comments, []);
		assert.equal(state.warnings.length, 1);
		assert.match(state.warnings[0], /Leaving PR #52 open/);
	});

	it("rejects superseding a bot PR whose branch commit is not machine-generated", async () => {
		const tampered = generatedCommit("0.6.7", STALE_BASE_SHA);
		tampered.commit.message = "release(version): Release 0.6.7\n\ntampered";
		const state = createState({
			branches: { [DEFAULT_BRANCH]: MASTER_SHA, "release/0.6.7": STALE_HEAD_SHA },
			pulls: [botPull(52, "0.6.7", STALE_HEAD_SHA, STALE_BASE_SHA)],
			commitDetails: { [STALE_HEAD_SHA]: tampered },
		});

		await assert.rejects(
			runOpenPrScript(state, { version: "0.7.0" }),
			/Refusing to supersede PR #52/,
		);

		const stale = state.pulls.find((pull) => pull.number === 52);
		assert.equal(stale.state, "open");
		assert.ok(state.branches.has("release/0.6.7"));
		assert.ok(
			state.pulls.some((pull) => pull.head.ref === "release/0.7.0" && pull.state === "open"),
			"the new release PR should stand even when supersede fails loudly",
		);
	});
});

describe("openReleasePr preconditions", () => {
	it("refuses a token minted for a different App before any API call", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });
		await assert.rejects(
			openReleasePr({
				github: createGithub(state),
				repo: { owner: OWNER, repo: REPO },
				core: { notice() {}, warning() {} },
				root: await writeArtifact("0.7.0", MASTER_SHA, NOTES),
				inputs: {
					baseSha: MASTER_SHA, version: "0.7.0", notesSha256: "", pluginName: PLUGIN,
					defaultBranch: DEFAULT_BRANCH, packageManager: "npm", appSlug: "other-bot", expectedAppSlug: APP_SLUG,
				},
			}),
			/Minted App slug other-bot does not match release-bot-app-slug notetweet-release-bot/,
		);
		assert.deepEqual(state.log, []);
	});

	it("refuses to open a PR when the default branch moved after planning", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: "9".repeat(40) } });
		await assert.rejects(runOpenPrScript(state, { version: "0.7.0" }), /master moved from a{40} to 9{40}; rerun release planning\./);
		assert.equal(state.pulls.length, 0);
	});

	it("explains a stray branch named release", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA, release: MASTER_SHA } });
		await assert.rejects(runOpenPrScript(state, { version: "0.7.0" }), /A branch named 'release' exists .* rerun release preparation\./);
		assert.equal(state.pulls.length, 0);
	});

	it("rejects an artifact whose version file is a symlink", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });
		const github = createGithub(state);
		const root = await writeArtifact("0.7.0", MASTER_SHA, NOTES);
		const file = path.join(root, "manifest.json");
		await fs.rename(file, `${file}.real`);
		await fs.symlink(`${file}.real`, file);
		await assert.rejects(
			openReleasePr({
				github, repo: { owner: OWNER, repo: REPO }, core: { notice() {}, warning() {} }, root,
				inputs: {
					baseSha: MASTER_SHA, version: "0.7.0", pluginName: PLUGIN, defaultBranch: DEFAULT_BRANCH,
					notesSha256: crypto.createHash("sha256").update(NOTES).digest("hex"),
					packageManager: "npm", appSlug: APP_SLUG, expectedAppSlug: APP_SLUG,
				},
			}),
			/Invalid release artifact: manifest\.json/,
		);
	});

	it("derives the version-file set from the package manager", async () => {
		const state = createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } });
		const root = await writeArtifact("0.7.0", MASTER_SHA, NOTES);
		await assert.rejects(
			openReleasePr({
				github: createGithub(state), repo: { owner: OWNER, repo: REPO }, core: { notice() {}, warning() {} }, root,
				inputs: {
					baseSha: MASTER_SHA, version: "0.7.0", pluginName: PLUGIN, defaultBranch: DEFAULT_BRANCH,
					notesSha256: crypto.createHash("sha256").update(NOTES).digest("hex"),
					packageManager: "pnpm", appSlug: APP_SLUG, expectedAppSlug: APP_SLUG,
				},
			}),
			/Release artifact metadata has an invalid file list\./,
		);
	});
});

describe("plan job helpers", () => {
	const repo = { owner: OWNER, repo: REPO };

	it("resolves the target SHA from the input or the default-branch head", async () => {
		const github = createGithub(createState({ branches: { [DEFAULT_BRANCH]: MASTER_SHA } }));
		assert.equal(await resolveTargetSha({ github, repo, targetSha: "", defaultBranch: DEFAULT_BRANCH }), MASTER_SHA);
		assert.equal(await resolveTargetSha({ github, repo, targetSha: "b".repeat(40), defaultBranch: DEFAULT_BRANCH }), "b".repeat(40));
		await assert.rejects(
			resolveTargetSha({ github, repo, targetSha: "HEAD~1", defaultBranch: DEFAULT_BRANCH }),
			/target SHA must be a full lowercase commit SHA: HEAD~1/,
		);
	});

	async function published(releases) {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "opw-current-"));
		tempRoots.push(root);
		await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: "0.6.7" }));
		const github = { rest: { repos: { listReleases: async () => ({ data: releases }) } }, paginate: async (fn, p) => (await fn(p)).data };
		return assertCurrentReleasePublished({ github, repo, root });
	}

	it("requires exactly one published stable release for the current version", async () => {
		const stable = { tag_name: "0.6.7", draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z" };
		await published([stable, { ...stable, tag_name: "0.6.6" }]);
		for (const releases of [[], [{ ...stable, draft: true }], [{ ...stable, prerelease: true }], [stable, stable]]) {
			await assert.rejects(published(releases), /Current version 0\.6\.7 does not have exactly one published stable GitHub release/);
		}
	});
});
