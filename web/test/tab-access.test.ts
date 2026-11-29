import assert from "node:assert/strict";
import test from "node:test";
import { tabVisibleForRole } from "../../packages/ui/src/lib/tabAccess.js";

test("the Credit tab is a member surface only", () => {
  assert.equal(tabVisibleForRole("billing", true), true);
  assert.equal(tabVisibleForRole("billing", false), false);
});

test("every other dashboard tab keeps applying to both roles", () => {
  for (const tab of ["overview", "models", "accounts", "invoices", "aliases", "tracing", "api-keys", "docs", "plugins", "updates", "users", "payments", "notifications", "security", "email", "account"]) {
    assert.equal(tabVisibleForRole(tab, true), true, tab);
    assert.equal(tabVisibleForRole(tab, false), true, tab);
  }
});

test("an unknown tab is not silently treated as an admin surface", () => {
  assert.equal(tabVisibleForRole("billing-export", false), true);
});
