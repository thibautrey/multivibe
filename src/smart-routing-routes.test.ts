import assert from "node:assert/strict";
import test from "node:test";
import { parseRuntimeMetrics } from "./smart-routing-routes.js";

test("runtime metrics accept the JSON contract", () => {
  const metrics = parseRuntimeMetrics('{"maxConcurrent": 16, "inFlight": 4}');
  assert.equal(metrics.maxConcurrent, 16);
  assert.equal(metrics.inFlight, 4);
});

test("runtime metrics accept a Prometheus exposition without throwing", () => {
  const metrics = parseRuntimeMetrics([
    "# HELP multivibe_max_concurrent Slots.",
    'multivibe_max_concurrent{pool="a"} 8',
    'multivibe_max_concurrent{pool="b"} 8',
    'vllm:num_requests_running{engine="0"} 4',
  ].join("\n"));
  assert.equal(metrics.maxConcurrent, 16, "series are summed");
  assert.equal(metrics.inFlight, undefined, "load stays with the edge");
});

test("a malformed body yields no metrics instead of an exception", () => {
  assert.deepEqual(parseRuntimeMetrics("not a metric"), {});
});
