import test from "node:test";
import assert from "node:assert/strict";
import { findInGroups, folderGroups } from "../scope-options.ts";
import { makeCheck } from "./reports-kit.ts";

const checks = [
  makeCheck("loose"), makeCheck("shop", { folder: "Kunder/Acme" }), makeCheck("api", { folder: "Kunder/Acme", type: "rest_endpoint" }),
  makeCheck("dns", { folder: "Kunder", type: "dns" }), makeCheck("job", { folder: "Backup", type: "heartbeat", url: "https://ping.example/secrettoken" }),
  makeCheck("dom", { folder: "Zoo/Deep", type: "domain" }),
];
const groups = folderGroups(checks);
const shape = (list: typeof groups) => list.map((g) => [g.path, g.count, g.checks.map((c) => c.id)]);

test("every monitor stands under its folder, folders above it included, without a folder last", () => {
  assert.deepEqual(shape(groups), [
    ["Backup", 1, ["job"]], ["Kunder", 3, ["dns"]], ["Kunder/Acme", 2, ["shop", "api"]], ["Zoo", 1, []], ["Zoo/Deep", 1, ["dom"]], [null, 1, ["loose"]],
  ]);
});

test("a folder's name lists its monitors", () => {
  assert.deepEqual(shape(findInGroups(groups, " acme ")), [["Kunder/Acme", 2, ["shop", "api"]]]);
  assert.equal(findInGroups(groups, "KUNDER").length, 2);
});

test("a monitor is found by name or address, a heartbeat never by its secret address", () => {
  assert.deepEqual(shape(findInGroups(groups, "api.example")), [["Kunder/Acme", 2, ["api"]]]);
  assert.deepEqual(findInGroups(groups, "secrettoken"), []);
  assert.deepEqual(findInGroups(groups, "nothing like it"), []);
  assert.equal(findInGroups(groups, "").length, groups.length);
});
