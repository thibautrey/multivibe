import assert from "node:assert/strict";
import test from "node:test";
import { normalizeBaseUrl } from "./index.js";

test("a public HTTPS provider URL is accepted for members and admins", () => {
  for (const allowPrivate of [false, true]) {
    assert.equal(
      normalizeBaseUrl("https://api.example.test/v1/", { allowPrivate }),
      "https://api.example.test/v1",
    );
  }
});

test("members cannot target loopback, private or carrier-grade-NAT hosts", () => {
  for (const url of [
    "http://127.0.0.1:11434",
    "http://localhost:11434",
    "http://10.1.2.3/v1",
    "http://172.16.0.1/v1",
    "http://192.168.250.5/v1",
    "http://100.64.0.1/v1",
    "http://[::1]:8000",
    "http://printer.local/v1",
  ]) {
    assert.throws(() => normalizeBaseUrl(url), /public host/, url);
  }
});

test("an administrator may target a local or private runtime", () => {
  assert.equal(
    normalizeBaseUrl("http://127.0.0.1:11434/v1", { allowPrivate: true }),
    "http://127.0.0.1:11434/v1",
  );
  assert.equal(
    normalizeBaseUrl("http://192.168.250.5:8000/v1", { allowPrivate: true }),
    "http://192.168.250.5:8000/v1",
  );
});

test("cloud metadata and link-local addresses are refused for everyone", () => {
  for (const url of [
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1",
    "http://instance-data/latest",
    "http://[fe80::1]/v1",
    "http://0.0.0.0:8080/v1",
  ]) {
    assert.throws(
      () => normalizeBaseUrl(url, { allowPrivate: true }),
      /metadata or link-local/,
      url,
    );
  }
});

test("only absolute HTTP(S) URLs without credentials are accepted", () => {
  assert.throws(() => normalizeBaseUrl("file:///etc/passwd"), /http or https/);
  assert.throws(() => normalizeBaseUrl("not a url"), /absolute HTTP/);
  assert.throws(() => normalizeBaseUrl("https://user:pass@example.test"), /credentials/);
  assert.equal(normalizeBaseUrl(""), undefined);
});
