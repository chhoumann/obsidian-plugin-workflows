import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { clock, retryRead } from "./release-github.mjs";
import { httpError } from "./test-support/fake-github.mjs";

const sleeps = [];
const realSleep = clock.sleep;
beforeEach(() => {
	sleeps.length = 0;
	clock.sleep = async (ms) => {
		sleeps.push(ms);
	};
});
afterEach(() => {
	clock.sleep = realSleep;
});

/** Fails once per [status, retry-after] pair, then succeeds. */
function failing(...failures) {
	return async () => {
		const next = failures.shift();
		if (!next) return "read";
		const [status, retryAfter] = next;
		throw Object.assign(httpError(status), {
			response: { headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } },
		});
	};
}

describe("retryRead", () => {
	it("waits at least as long as Retry-After asks, and keeps backing off", async () => {
		assert.equal(await retryRead(failing([503, "60"], [503], [503, "1"], [503, "0"])), "read");
		assert.deepEqual(sleeps, [60000, 2000, 4000, 8000]);
	});

	it("reads an HTTP-date Retry-After", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T00:00:00Z") });
		await retryRead(failing([503, "Fri, 25 Dec 2026 00:01:30 GMT"], [503, "Thu, 24 Dec 2026 00:00:00 GMT"], [503, "soon"]));
		assert.deepEqual(sleeps, [90000, 2000, 4000]);
	});

	it("retries a rate limit only when GitHub says when to come back", async () => {
		assert.equal(await retryRead(failing([429, "30"], [403, "5"])), "read");
		assert.deepEqual(sleeps, [30000, 5000]);
		await assert.rejects(retryRead(failing([403])), { status: 403 });
		await assert.rejects(retryRead(failing([404])), { status: 404 });
	});
});
