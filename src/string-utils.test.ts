import assert from "node:assert/strict";
import test from "node:test";
import {
  bearerTokenFromAuthorization,
  trimTrailingSlashes,
} from "./string-utils.js";

test("URL suffix trimming preserves internal paths and empty values", () => {
  for (const [input, expected] of [
    ["", ""], ["/", ""], ["///", ""],
    ["https://api.example/v1///", "https://api.example/v1"],
    ["https://api.example/v1", "https://api.example/v1"],
    ["/first//second/", "/first//second"],
  ]) assert.equal(trimTrailingSlashes(input), expected);
});

test("bearer token extraction accepts the usual header shapes", () => {
  for (const [input, expected] of [
    ["Bearer test-key", "test-key"],
    ["bearer test-key", "test-key"],
    ["BEARER test-key", "test-key"],
    ["Bearer   test-key", "test-key"],
    ["Bearer\ttest-key", "test-key"],
    ["  Bearer test-key", undefined],
    ["Bearer ", undefined],
    ["Bearer", undefined],
    ["", undefined],
    [undefined, undefined],
    [null, undefined],
    ["Basic dXNlcjpwYXNz", undefined],
    ["Token test-key", undefined],
  ] as const) {
    assert.equal(bearerTokenFromAuthorization(input), expected, String(input));
  }
});

test("bearer token extraction stays linear on hostile whitespace runs", () => {
  // `^Bearer\s+(.+)$` backtracks quadratically here; the slice-based scan must not.
  const hostile = `Bearer${"\t".repeat(200_000)}`;
  const started = process.hrtime.bigint();
  const token = bearerTokenFromAuthorization(hostile);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(token, undefined);
  assert.ok(elapsedMs < 250, `took ${elapsedMs.toFixed(1)}ms`);
});
