import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createArtifactManifest, resolveReleaseConfig, writeReleaseContext } from "./release-contract.mjs";
import { clock } from "./release-github.mjs";
import { publishRelease, registerReleaseTag } from "./release-publish.mjs";
import { FakeGitHub, OWNER, REPO, httpError, sha } from "./test-support/fake-github.mjs";

const VERSION = "1.1.0";
const ASSETS = ["main.js", "manifest.json", "styles.css"];
const NOTES = "## 1.1.0\n\n### Features\n\n* add threads\n";

const sleeps = [];
const realSleep = clock.sleep;
const tempDirs = [];
beforeEach(() => {
	sleeps.length = 0;
	clock.sleep = async (ms) => {
		sleeps.push(ms);
	};
});
afterEach(() => {
	clock.sleep = realSleep;
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function released() {
	const gh = new FakeGitHub();
	const base = gh.commit("feat: add threads", []);
	const releaseSha = gh.commit("release(version): Release 1.1.0 (#7)", [base]);
	gh.refs.set("heads/master", { type: "commit", sha: releaseSha });
	const identity = { baseSha: base, prNumber: 7, releaseSha, repository: `${OWNER}/${REPO}`, version: VERSION };
	return { gh, identity, releaseSha };
}

/** Builds the payload the build job uploads, with the toolkit's own writers. */
function payload(identity, contents = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "opw-payload-"));
	tempDirs.push(root);
	const files = {
		"main.js": "console.log('threads');\n",
		"manifest.json": JSON.stringify({ id: "notetweet", version: VERSION }),
		"styles.css": ".thread {}\n",
		...contents,
	};
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
	createArtifactManifest({
		artifacts: ASSETS,
		config: resolveReleaseConfig({ assets: ASSETS }),
		output: path.join(root, "release-assets.json"),
		root,
	});
	writeReleaseContext({ identity, output: path.join(root, "release-context.json") });
	fs.writeFileSync(path.join(root, "release-notes.md"), NOTES);
	return root;
}

function publish(fx, root = payload(fx.identity)) {
	return publishRelease({
		github: fx.gh, repo: fx.gh.repo, core: fx.gh.core, root, identity: fx.identity, manifestId: "notetweet", assets: ASSETS,
	});
}

describe("registerReleaseTag", () => {
	const register = (fx) =>
		registerReleaseTag({ github: fx.gh, repo: fx.gh.repo, core: fx.gh.core, releaseSha: fx.releaseSha, version: VERSION });

	it("creates the tag at the release commit, and accepts it on a rerun", async () => {
		const fx = released();
		await register(fx);
		assert.deepEqual(fx.gh.refs.get(`tags/${VERSION}`), { type: "commit", sha: fx.releaseSha });
		await register(fx);
		assert.deepEqual(fx.gh.writes(), ["git.createRef"]);
	});

	it("waits out read-after-write lag however long it takes", async () => {
		const fx = released();
		fx.gh.failNext("git.getRef", ...Array(15).fill(404));
		await register(fx);
		assert.deepEqual(sleeps, Array.from({ length: 14 }, (_, index) => 1000 * 2 ** index));
	});

	it("fails at once when GitHub refuses to create the tag", async () => {
		const fx = released();
		fx.gh.rest.git.createRef = async () => {
			throw httpError(422, "Repository rule violations found");
		};
		await assert.rejects(register(fx), /Repository rule violations found/);
		assert.deepEqual(sleeps, []);
	});

	it("rejects a tag on another commit and a higher stable tag", async () => {
		const moved = released();
		moved.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: sha("elsewhere") });
		await assert.rejects(register(moved), /Tag 1\.1\.0 points to [0-9a-f]{40}, expected/);

		const overtaken = released();
		overtaken.gh.refs.set("tags/1.10.0", { type: "commit", sha: sha("later") });
		overtaken.gh.refs.set("tags/v9.0.0", { type: "commit", sha: sha("ignored") });
		await assert.rejects(register(overtaken), /Higher stable tag 1\.10\.0 appeared before release 1\.1\.0\./);
		assert.deepEqual(overtaken.gh.writes(), []);
	});

	it("treats a 422 from a concurrent create as success only if the tag matches", async () => {
		const fx = released();
		const create = fx.gh.rest.git.createRef;
		fx.gh.rest.git.createRef = async (params) => {
			fx.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: fx.releaseSha });
			await create(params);
		};
		await register(fx);

		const raced = released();
		raced.gh.rest.git.createRef = async () => {
			raced.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: sha("racer") });
			throw httpError(422, "Reference already exists - https://docs.github.com/rest/git/refs#create-a-reference");
		};
		await assert.rejects(register(raced), /points to [0-9a-f]{40}, expected/);
	});
});

describe("publishRelease", () => {
	function tagged() {
		const fx = released();
		fx.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: fx.releaseSha });
		fx.gh.refs.set(`heads/release-run/${VERSION}`, { type: "commit", sha: fx.releaseSha });
		return fx;
	}

	it("publishes a verified draft and deletes the recovery branch", async () => {
		const fx = tagged();
		assert.deepEqual(await publish(fx), { published: true });
		const [release] = fx.gh.releases;
		assert.equal(release.draft, false);
		assert.equal(release.body, NOTES);
		assert.deepEqual(fx.gh.assets.get(release.id).map((asset) => asset.name).sort(), ASSETS);
		assert.equal(fx.gh.refs.has(`heads/release-run/${VERSION}`), false);
		const uploads = fx.gh.calls.filter(([name]) => name === "repos.uploadReleaseAsset").map(([, p]) => [p.name, p.headers["content-type"]]);
		assert.deepEqual(uploads.sort(), [["main.js", "text/javascript"], ["manifest.json", "application/json"], ["styles.css", "text/css"]]);
		// Each remote asset is downloaded and re-hashed before and after publication.
		assert.equal(fx.gh.callNames().filter((name) => name.startsWith("request GET")).length, ASSETS.length * 2);
	});

	/** Makes getRelease show the draft for `reads` more reads after publication. */
	function lagPublication(fx, reads, onLag = () => {}) {
		const getRelease = fx.gh.rest.repos.getRelease;
		fx.gh.rest.repos.getRelease = async (params) => {
			const { data } = await getRelease(params);
			if (reads === 0) return { data };
			reads -= 1;
			onLag();
			return { data: { ...data, draft: true } };
		};
	}

	it("waits past 30 reads for the release to show as public", async () => {
		const fx = tagged();
		lagPublication(fx, 35);
		assert.deepEqual(await publish(fx), { published: true });
		assert.equal(sleeps.length, 35);
	});

	it("stops waiting for a release whose tag moved", async () => {
		const fx = tagged();
		lagPublication(fx, Infinity, () => fx.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: sha("moved") }));
		await assert.rejects(publish(fx), /Release tag 1\.1\.0 changed while waiting for the release\./);
		assert.equal(sleeps.length, 1);
	});

	it("verifies an already published release byte-for-byte without changing it", async () => {
		const fx = tagged();
		await publish(fx);
		fx.gh.refs.set(`heads/release-run/${VERSION}`, { type: "commit", sha: fx.releaseSha });
		const before = fx.gh.writes().length;
		assert.deepEqual(await publish(fx), { published: false });
		assert.deepEqual(fx.gh.writes().slice(before), ["git.deleteRef"]);
	});

	it("refuses a published release whose remote asset bytes differ", async () => {
		const fx = tagged();
		await publish(fx);
		const [asset] = fx.gh.assets.get(fx.gh.releases[0].id).filter((candidate) => candidate.name === "main.js");
		asset.data = Buffer.from("console.log('evil');\n".padEnd(asset.size, " "));
		delete asset.digest;
		await assert.rejects(publish(fx), /Downloaded GitHub release asset digest mismatch: main\.js/);
	});

	it("restores an exact orphaned draft to its tag instead of creating a second release", async () => {
		const fx = tagged();
		await publish(fx);
		const release = fx.gh.releases[0];
		Object.assign(release, { draft: true, tag_name: "untagged-0a1b2c" });
		fx.gh.refs.set(`heads/release-run/${VERSION}`, { type: "commit", sha: fx.releaseSha });
		assert.deepEqual(await publish(fx), { published: true });
		assert.equal(fx.gh.releases.length, 1);
		assert.equal(release.tag_name, VERSION);
		assert.equal(release.draft, false);
		assert.match(fx.gh.notices.join("\n"), /Restored exact orphaned draft release 1\.1\.0/);
	});

	it("refuses to publish when the tag does not point at the release commit", async () => {
		const fx = tagged();
		fx.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: sha("moved") });
		await assert.rejects(publish(fx), /Tag 1\.1\.0 does not point to/);
		assert.deepEqual(fx.gh.writes(), []);
	});

	it("refuses two releases for the version", async () => {
		const fx = tagged();
		fx.gh.releases.push({ id: 1, tag_name: VERSION, draft: true }, { id: 2, tag_name: VERSION, draft: true });
		await assert.rejects(publish(fx), /Multiple releases use tag 1\.1\.0\./);
	});

	it("checks the payload before touching the API", async () => {
		const fx = tagged();
		const root = payload(fx.identity);
		fs.writeFileSync(path.join(root, "main.js"), "tampered");
		await assert.rejects(publish(fx, root), /Release asset does not match its manifest: main\.js/);
		assert.deepEqual(fx.gh.callNames(), []);

		const other = payload({ ...fx.identity, prNumber: 8 });
		await assert.rejects(publish(fx, other), /Release context does not match the validated release identity\./);
	});

	it("leaves the recovery branch when it points elsewhere", async () => {
		const fx = tagged();
		fx.gh.refs.set(`heads/release-run/${VERSION}`, { type: "commit", sha: sha("other") });
		await assert.rejects(publish(fx), /Recovery branch points to [0-9a-f]{40}, expected/);
		assert.equal(fx.gh.releases[0].draft, false, "the release itself is already public");
	});
});

it("hashes downloads that arrive as Buffer, ArrayBuffer or typed views", async () => {
	for (const wrap of [(bytes) => bytes, (bytes) => new Uint8Array(bytes).buffer, (bytes) => new DataView(new Uint8Array(bytes).buffer)]) {
		const fx = released();
		fx.gh.refs.set(`tags/${VERSION}`, { type: "commit", sha: fx.releaseSha });
		const request = fx.gh.request;
		fx.gh.request = async (route, params) => {
			const response = await request(route, params);
			return { data: wrap(Buffer.from(response.data)) };
		};
		assert.deepEqual(await publish(fx), { published: true });
	}
});
