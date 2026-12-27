import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runReview } from "../review-toolkit/review.mjs";
import { findStep, loadWorkflow, runStep, toolkitRoot } from "./test-support/workflows.mjs";

// Runs the review CLI on small plugins built from the committed fixture. Each
// regression case reproduces the shape of a finding the community directory
// review reported on a real plugin release.

const toolkit = path.join(toolkitRoot, "review-toolkit");
const fixture = path.join(toolkitRoot, "scripts/fixtures/review-plugin");
const obsidianTypings = path.join(toolkit, "node_modules/obsidian");

const CLEAN_MAIN = `import { Plugin } from "obsidian";

export default class ReviewFixture extends Plugin {
	onload(): void {}
}
`;

/** A plugin root with the fixture's metadata, a real copy of the obsidian typings and the given files. */
function plugin(t, files = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "opw-review-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	for (const name of ["manifest.json", "versions.json", "LICENSE", "package.json", "tsconfig.json"]) {
		fs.copyFileSync(path.join(fixture, name), path.join(root, name));
	}
	fs.cpSync(obsidianTypings, path.join(root, "node_modules/obsidian"), { recursive: true, dereference: true });
	for (const [name, content] of Object.entries({ "src/main.ts": CLEAN_MAIN, ...files })) {
		const file = path.join(root, name);
		if (content === null) {
			fs.rmSync(file);
			continue;
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, "\t")}\n`);
	}
	return root;
}

function manifest(overrides) {
	return { ...JSON.parse(fs.readFileSync(path.join(fixture, "manifest.json"), "utf8")), ...overrides };
}

// Reuse the TypeScript and ESLint imports across sequential fixtures. The
// isolation tests below still exercise the CLI in a fresh process.
async function review(root, ...args) {
	const report = path.join(root, "report.json");
	const result = await runReview(["--root", root, "--json", report, ...args], root);
	return { ...result, report: JSON.parse(fs.readFileSync(report, "utf8")) };
}

function reviewCli(root, ...args) {
	const report = path.join(root, "..", `${path.basename(root)}.json`);
	const result = spawnSync(process.execPath, [path.join(toolkit, "review.mjs"), "--root", root, "--json", report, ...args], {
		cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "" },
	});
	assert.ifError(result.error);
	const json = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, "utf8")) : undefined;
	fs.rmSync(report, { force: true });
	return { ...result, report: json };
}

/** "file:line rule" for each finding of the given severity. */
function found(report, severity) {
	return report.findings
		.filter((finding) => finding.severity === severity)
		.map((finding) => `${finding.file}${finding.line ? `:${finding.line}` : ""} ${finding.rule}`)
		.sort();
}

describe("repository scope", () => {
	// MetaEdit 1.12.3: the directory delisted the plugin for innerHTML
	// assignments in its docs site, outside src/ and with its own tsconfig.
	it("reports innerHTML in a website folder (MetaEdit 1.12.3)", async (t) => {
		const root = plugin(t, {
			"website/tsconfig.json": { extends: "astro/tsconfigs/strict", include: ["src/**/*.ts"] },
			"website/src/landing/demo.ts": `export function show(panel: HTMLElement, html: string): void {
	panel.innerHTML = html;
}
`,
		});
		const { status, report, stdout } = await review(root);
		assert.equal(status, 1, stdout);
		assert.deepEqual(found(report, "error"), ["website/src/landing/demo.ts:2 no-unsanitized/property"]);
		assert.deepEqual(found(report, "warning"), ["website/src/landing/demo.ts:2 @microsoft/sdl/no-inner-html"]);
	});

	it("skips the paths the directory ignores", async (t) => {
		const code = 'document.body.innerHTML = location.hash;\n';
		const css = '.b { background: url("https://example.com/a.png"); }\n';
		const ignored = ["src/main.test.ts", "src/__tests__/a.ts", "tests/a.ts", "docs/src/a.ts", "scripts/tool.ts", "dist/a.ts", "website/vite.config.ts", "tool.mjs"];
		const root = plugin(t, {
			...Object.fromEntries(ignored.map((file) => [file, code])),
			"docs/site.css": css,
			"dist/a.css": css,
			"website/build/a.css": css,
			"node_modules/dep/a.css": css,
		});
		const { status, report, stdout } = await review(root);
		assert.equal(status, 0, stdout);
		assert.deepEqual(report.findings, []);
		assert.deepEqual(report.files, { eslint: 1, stylelint: 0 });
	});

	it("warns about a source file no TypeScript project includes", async (t) => {
		const { status, report, stdout } = await review(plugin(t, { "tools/orphan.js": "export const orphan = 1;\n" }));
		assert.equal(status, 0, stdout);
		assert.deepEqual(found(report, "warning"), ["tools/orphan.js parse-error"]);
		assert.match(stdout, /tools\/orphan\.js {2}warning {2}parse-error {2}Could not analyze this file: .*project service/);
		assert.equal(report.files.eslint, 1);
	});
});

describe("type-aware rules", () => {
	// QuickAdd 2.35.1: eleven setCssStyles calls with unquoted keys and fixed
	// values, which eslint-plugin-obsidianmd 0.4.1 did not inspect.
	it("reports fixed values passed to setCssStyles (QuickAdd 2.35.1)", async (t) => {
		const root = plugin(t, {
			"src/main.ts": `import { Modal, Plugin, TextComponent } from "obsidian";

export default class ReviewFixture extends Plugin {
	onload(): void {
		const field = new TextComponent(document.body);
		field.inputEl.setCssStyles({ width: "100%" });
		document.body.setCssStyles({
			display: "flex",
			gap: "0.5rem",
		});
		const width = document.body.clientWidth;
		document.body.setCssStyles({ maxHeight: "", width: \`\${width}px\`, left: "0px" });
		document.body.setCssStyles({ width: \`\${width}px\` });
		document.body.setCssProps({ "--fixture-width": \`\${width}px\` });
		new Modal(this.app).open();
	}
}
`,
		});
		const { status, report, stdout } = await review(root);
		assert.equal(status, 1, stdout);
		assert.deepEqual(found(report, "error"), [
			"src/main.ts:12 obsidianmd/no-static-styles-assignment",
			"src/main.ts:6 obsidianmd/no-static-styles-assignment",
			"src/main.ts:8 obsidianmd/no-static-styles-assignment",
		]);
	});

	// MetaEdit 1.12.1: subscribed to the 1.16.0 property-menu event with a
	// 1.13.4 floor. The older rule collapsed Workspace.on overloads to 0.10.2.
	it("reports a property-menu subscription below 1.16.0 (MetaEdit 1.12.1)", async (t) => {
		const source = (guarded) => `import { Plugin${guarded ? ", requireApiVersion" : ""} } from "obsidian";

export default class ReviewFixture extends Plugin {
	onload(): void {
		${guarded ? 'if (requireApiVersion("1.16.0")) ' : ""}this.registerEvent(this.app.workspace.on("property-menu", () => {}));
		this.registerEvent(this.app.workspace.on("file-menu", () => {}));
	}
}
`;
		const unguarded = await review(plugin(t, { "src/main.ts": source(false) }));
		assert.equal(unguarded.status, 1, unguarded.stdout);
		assert.deepEqual(found(unguarded.report, "error"), ["src/main.ts:5 obsidianmd/no-unsupported-api"]);
		assert.match(unguarded.report.findings[0].message, /'Workspace\.on' requires Obsidian v1\.16\.0, but minAppVersion is 1\.13\.4/);

		const guarded = await review(plugin(t, { "src/main.ts": source(true) }));
		assert.equal(guarded.status, 0, guarded.stdout);
		assert.deepEqual(guarded.report.findings, []);

		const raised = await review(plugin(t, { "src/main.ts": source(false), "manifest.json": manifest({ minAppVersion: "1.16.0" }) }));
		assert.equal(raised.status, 0, raised.stdout);
	});

	// PodNotes 2.29.2: an inline new Component() passed to MarkdownRenderer.render
	// has no owner to unload it.
	it("reports an unowned Component passed to MarkdownRenderer.render (PodNotes 2.29.2)", async (t) => {
		const root = plugin(t, {
			"src/main.ts": `import { Component, MarkdownRenderer, Plugin } from "obsidian";

export default class ReviewFixture extends Plugin {
	private preview = new Component();

	onload(): void {
		void MarkdownRenderer.render(this.app, "# Hi", document.body, "", new Component());
		this.preview.load();
		void MarkdownRenderer.render(this.app, "# Hi", document.body, "", this.preview);
	}

	onunload(): void {
		this.preview.unload();
	}
}
`,
		});
		const { status, report, stdout } = await review(root);
		assert.equal(status, 1, stdout);
		assert.deepEqual(found(report, "error"), ["src/main.ts:7 obsidianmd/no-plugin-as-component"]);
	});

	it("keeps the promise and DOM helper rules advisory", async (t) => {
		const root = plugin(t, {
			"src/main.ts": `import { Plugin } from "obsidian";

export default class ReviewFixture extends Plugin {
	onload(): void {
		activeDocument.body.createEl("div", { cls: "fixture" });
		this.addRibbonIcon("dice", "Save", async () => {
			await this.saveData({});
		});
	}
}
`,
		});
		const { status, report, stdout } = await review(root);
		assert.equal(status, 0, stdout);
		assert.deepEqual(found(report, "warning"), ["src/main.ts:5 obsidianmd/prefer-create-el"]);
		assert.equal(report.errors, 0);
	});
});

describe("plugin metadata", () => {
	// Auralite 1.7.1: the directory rejected a blank description and the missing
	// root license.
	it("reports a blank description and a missing LICENSE (Auralite 1.7.1)", async (t) => {
		const root = plugin(t, { "manifest.json": manifest({ description: "" }), LICENSE: null });
		const { status, report, stdout } = await review(root);
		assert.equal(status, 1, stdout);
		assert.deepEqual(found(report, "error"), ["LICENSE license-missing", "manifest.json manifest-missing-required-field"]);
		assert.match(stdout, /manifest\.json {2}error {2}manifest-missing-required-field {2}Plugin manifest is missing required field: description\./);
		assert.match(stdout, /LICENSE {2}error {2}license-missing {2}No LICENSE file found in the repository root\./);
	});

	it("points manifest findings at the field's line and keeps style advice advisory", async (t) => {
		const root = plugin(t, {
			"manifest.json": manifest({
				name: "Fixture Plugin",
				description: "Fixture Plugin does things for this plugin",
				authorUrl: "http://example.com",
				helpUrl: "https://example.com/docs",
			}),
		});
		const { status, report } = await review(root);
		assert.equal(status, 1);
		assert.deepEqual(found(report, "error"), ["manifest.json:3 manifest-disallowed-name", "manifest.json:9 manifest-url-non-https"]);
		assert.deepEqual(found(report, "warning"), [
			"manifest.json:10 manifest-unknown-field",
			"manifest.json:6 manifest-description-punctuation",
			"manifest.json:6 manifest-description-self-reference",
			"manifest.json:6 manifest-description-starts-with-name",
		]);
	});

	it("warns, not fails, on a plugin ID the directory may already list", async (t) => {
		const root = plugin(t, { "manifest.json": manifest({ id: "obsidian-fixture" }) });
		const { status, report } = await review(root);
		assert.equal(status, 0);
		assert.deepEqual(found(report, "warning"), ["manifest.json:2 manifest-id-banned-word"]);
	});

	it("rejects a manifest that is not the plugin schema and malformed versions.json", async (t) => {
		const schema = await review(plugin(t, { "manifest.json": manifest({ version: 1 }) }));
		assert.deepEqual(found(schema.report, "error"), ["manifest.json manifest-schema-invalid"]);
		const versions = await review(plugin(t, { "versions.json": "[]\n" }));
		assert.deepEqual(found(versions.report, "error"), ["versions.json versions-invalid-format"]);
	});
});

describe("Stylelint profile", () => {
	// MetaEdit 1.12.1: the directory warned about :has() in styles.css.
	it("warns about :has() in shipped CSS (MetaEdit 1.12.1)", async (t) => {
		const root = plugin(t, { "styles.css": ".suggestion-item:has(.metaedit-suggester-action-button) {\n\tdisplay: flex;\n}\n" });
		const { status, report, stdout } = await review(root);
		assert.equal(status, 0, stdout);
		assert.deepEqual(found(report, "warning"), ["styles.css:1 selector-pseudo-class-disallowed-list"]);
		assert.equal(report.files.stylelint, 1);
	});

	it("fails on external URLs in any reviewed CSS file", async (t) => {
		const root = plugin(t, {
			"styles.css": ".a { color: red; }\n",
			"website/src/site.css": '.b { background: url("https://example.com/a.png"); }\n',
		});
		const { status, report } = await review(root);
		assert.equal(status, 1);
		assert.deepEqual(found(report, "warning"), ["styles.css:1 color-named"]);
		assert.deepEqual(found(report, "error"), [
			"website/src/site.css:1 function-url-scheme-allowed-list",
			"website/src/site.css:1 function-url-scheme-disallowed-list",
		]);
		assert.equal(report.files.stylelint, 2);
	});
});

describe("isolation from the plugin", () => {
	it("leaves the plugin's node_modules untouched and ignores its lint configs", (t) => {
		const root = plugin(t, {
			"src/main.ts": `import { Plugin } from "obsidian";

export default class ReviewFixture extends Plugin {
	onload(): void {
		this.registerEvent(this.app.workspace.on("property-menu", () => {}));
	}
}
`,
			"styles.css": ".a { display: flex; }\n",
			"eslint.config.mjs": 'throw new Error("the plugin\'s ESLint config was loaded");\n',
			".stylelintrc.json": { rules: { "color-named": "always" } },
		});
		const listing = () => execFileSync("find", ["node_modules", "-printf", "%p %s %T@\n"], { cwd: root, encoding: "utf8" });
		const before = listing();
		const { status, report, stderr } = reviewCli(root);
		assert.equal(status, 1, stderr);
		assert.deepEqual(found(report, "error"), ["src/main.ts:5 obsidianmd/no-unsupported-api"]);
		// eslint-plugin-obsidianmd 0.6.0 writes node_modules/.cache/eslint-plugin-obsidianmd/since-map.json
		// next to the typings; an older plugin reading that cache crashes.
		assert.equal(fs.existsSync(path.join(root, "node_modules/.cache")), false, "the review wrote a cache into the plugin's node_modules");
		assert.equal(listing(), before);
		assert.deepEqual(fs.readdirSync(root).sort(), [".stylelintrc.json", "LICENSE", "eslint.config.mjs", "manifest.json", "node_modules", "package.json", "src", "styles.css", "tsconfig.json", "versions.json"]);
	});

	it("refuses to run without the obsidian typings or a TypeScript project", (t) => {
		const root = plugin(t);
		fs.rmSync(path.join(root, "node_modules"), { recursive: true });
		const untyped = reviewCli(root);
		assert.equal(untyped.status, 2);
		assert.match(untyped.stderr, /Could not resolve obsidian\/obsidian\.d\.ts .* Install the plugin's dependencies/);

		const empty = reviewCli(plugin(t, { "tsconfig.json": null }));
		assert.equal(empty.status, 2);
		assert.match(empty.stderr, /Could not analyze any source file .* needs a tsconfig\.json/);
	});

	it("prints GitHub annotations with paths relative to the working directory", (t) => {
		const root = plugin(t, { LICENSE: null, "styles.css": ".a:has(.b) { display: flex; }\n" });
		const result = spawnSync(process.execPath, [path.join(toolkit, "review.mjs"), "--root", path.basename(root)], {
			cwd: path.dirname(root), encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true" },
		});
		const name = path.basename(root);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stdout, new RegExp(`^::error file=${name}/LICENSE,title=license-missing::No LICENSE file found`, "m"));
		assert.match(result.stdout, new RegExp(`^::warning file=${name}/styles\\.css,title=selector-pseudo-class-disallowed-list,line=1,col=3::Avoid :has\\(\\)`, "m"));
		assert.match(result.stdout, /^1 errors, 1 warnings\. Errors fail the community directory review/m);
	});
});

describe("output larger than a pipe holds", () => {
	// A Linux pipe holds 64 KiB. Node tries a write twice before it waits for
	// the reader, so a fast reader gets at most two pipefuls without waiting.
	const WRITTEN_WITHOUT_WAITING = 2 * 64 * 1024;

	/** Runs the review CLI with stdout and stderr on one shell pipe, as in `review.mjs 2>&1 | cat`. */
	function reviewThroughPipe(root, ...args) {
		const result = spawnSync(
			"bash",
			["-c", '"$@" 2>&1 | cat; exit "${PIPESTATUS[0]}"', "bash", process.execPath, path.join(toolkit, "review.mjs"), "--root", root, ...args],
			{ cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "" } },
		);
		assert.ifError(result.error);
		return { status: result.status, output: result.stdout, lines: result.stdout.trimEnd().split("\n") };
	}

	function assertDelivered({ output, lines }, lastLine) {
		assert.equal(lines.at(-1), lastLine, `the output was cut off after ${Buffer.byteLength(output)} bytes`);
		assert.ok(Buffer.byteLength(output) > WRITTEN_WITHOUT_WAITING, "the output is too small to be cut off");
	}

	it("delivers every warning and the summary of a passing review", (t) => {
		const result = reviewThroughPipe(plugin(t, { "styles.css": ".a { color: red; }\n".repeat(1000) }));
		assertDelivered(result, "0 errors, 1000 warnings.");
		assert.equal(result.lines.filter((line) => /^styles\.css:\d+:\d+ {2}warning {2}color-named {2}/.test(line)).length, 1000);
		assert.equal(result.status, 0);
	});

	it("delivers every error and the summary of a failing review", (t) => {
		const result = reviewThroughPipe(plugin(t, { "styles.css": '.a { background: url("https://example.com/a.png"); }\n'.repeat(500) }));
		assertDelivered(result, "1000 errors, 0 warnings. Errors fail the community directory review; fix them before submitting.");
		assert.equal(result.lines.filter((line) => /^styles\.css:\d+:\d+ {2}error {2}function-url-scheme-/.test(line)).length, 1000);
		assert.equal(result.status, 1);
	});

	it("delivers the whole error when the review cannot run", (t) => {
		// The error quotes the path in full and again shortened to 10,000
		// characters. One Linux argument holds at most 128 KiB.
		const result = reviewThroughPipe(plugin(t), "--json", "x".repeat(130_000));
		assertDelivered(result, "}");
		assert.ok(result.output.includes("code: 'ENAMETOOLONG'"));
		assert.equal(result.status, 2);
	});
});

// The shipped install step, run in a caller checkout whose pnpm pin, workspace
// file and .npmrc would change an install that picked them up.
it("installs the review toolkit from its own lockfile, ignoring the caller's pnpm config", (t) => {
	const { workflow } = loadWorkflow(".github/workflows/obsidian-review.yml");
	const step = findStep(workflow, "Install review toolkit");
	const caller = fs.mkdtempSync(path.join(os.tmpdir(), "opw-review-caller-"));
	const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "opw-review-temp-"));
	t.after(() => {
		fs.rmSync(caller, { recursive: true, force: true });
		fs.rmSync(runnerTemp, { recursive: true, force: true });
	});
	const checkout = path.join(caller, ".obsidian-review-toolkit/review-toolkit");
	for (const file of execFileSync("git", ["ls-files", "review-toolkit"], { cwd: toolkitRoot, encoding: "utf8" }).split("\n").filter(Boolean)) {
		fs.mkdirSync(path.dirname(path.join(caller, ".obsidian-review-toolkit", file)), { recursive: true });
		fs.copyFileSync(path.join(toolkitRoot, file), path.join(caller, ".obsidian-review-toolkit", file));
	}
	assert.ok(fs.existsSync(path.join(checkout, "review.mjs")));
	fs.writeFileSync(path.join(caller, "package.json"), '{"name":"caller","private":true,"packageManager":"pnpm@12.14.0"}\n');
	fs.writeFileSync(path.join(caller, "pnpm-workspace.yaml"), "nodeLinker: hoisted\nminimumReleaseAge: 999999999\n");
	fs.writeFileSync(path.join(caller, ".npmrc"), "node-linker=hoisted\n");

	const result = runStep(step, caller, { RUNNER_TEMP: runnerTemp });
	assert.equal(result.status, 0, result.stderr + result.stdout);

	const installed = path.join(runnerTemp, "obsidian-review-toolkit");
	const pin = JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8")).packageManager.split("@")[1];
	assert.match(result.stdout, new RegExp(`using pnpm v${pin.replaceAll(".", "\\.")}`));
	assert.ok(fs.existsSync(path.join(installed, "node_modules/.pnpm")), "the caller's hoisted node-linker was applied");
	assert.ok(fs.existsSync(path.join(installed, "node_modules/eslint-plugin-obsidianmd/package.json")));
	assert.equal(fs.existsSync(path.join(installed, "node_modules/obsidian")), false, "development dependencies were installed");
	assert.match(
		fs.readFileSync(path.join(installed, "node_modules/eslint-plugin-obsidianmd/dist/lib/rules/noUnsupportedApi.js"), "utf8"),
		/obsidian-review: the cache lives in the linted project's node_modules/,
	);
	assert.deepEqual(fs.readdirSync(caller).sort(), [".npmrc", "package.json", "pnpm-workspace.yaml"]);
});
