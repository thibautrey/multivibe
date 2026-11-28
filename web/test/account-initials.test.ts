import assert from "node:assert/strict";
import test from "node:test";
import { accountInitials } from "../../packages/ui/src/lib/ui.js";

test("a display name produces the first and last initials", () => {
  assert.equal(accountInitials("Thibaut Rey", "someone@example.com"), "TR");
  assert.equal(accountInitials("Thibaut", "someone@example.com"), "TH");
  assert.equal(accountInitials("thibaut.rey", "someone@example.com"), "TR");
  assert.equal(accountInitials("  Jean   Luc  Picard ", undefined), "JP");
});

test("without a name the email local part stands in", () => {
  assert.equal(accountInitials(undefined, "sam@example.com"), "SA");
  assert.equal(accountInitials(null, "a@example.com"), "A");
  assert.equal(accountInitials("   ", "sam@example.com"), "SA");
});

test("a missing identity never throws or renders blank", () => {
  assert.equal(accountInitials(), "?");
  assert.equal(accountInitials("", ""), "?");
});
