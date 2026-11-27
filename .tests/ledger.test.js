"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const ledger = require("../src/ledger");
const depLedger = require("../src/depLedger");

test("ledger: load returns array and handles missing file", () => {
  const list = ledger.load();
  assert.ok(Array.isArray(list));
});

test("ledger: add and get works with atomic write", async () => {
  const testTrx = "test_" + Date.now();
  const entry = {
    trx: testTrx,
    chat: 999999999,
    voucher: "Test Voucher",
    status: "Pending",
  };
  await ledger.add(entry);
  const found = ledger.get(testTrx);
  assert.ok(found);
  assert.strictEqual(found.trx, testTrx);
  assert.strictEqual(found.status, "Pending");

  // update status
  await ledger.updateStatus(testTrx, { status: "Sukses" });
  const updated = ledger.get(testTrx);
  assert.strictEqual(updated.status, "Sukses");
  assert.ok(updated.updatedAt > 0);

  // clean up test entry
  const all = ledger.load().filter((x) => x.trx !== testTrx);
  await ledger.save(all);
  assert.strictEqual(ledger.get(testTrx), undefined);
});

test("depLedger: add and get works with atomic write", async () => {
  const testDepId = "dep_test_" + Date.now();
  const entry = {
    depId: testDepId,
    chat: 999999999,
    jumlah: "Rp 50.000",
  };
  await depLedger.add(entry);
  const found = depLedger.get(testDepId);
  assert.ok(found);
  assert.strictEqual(found.depId, testDepId);

  // clean up test entry
  const all = depLedger.load().filter((x) => x.depId !== testDepId);
  await depLedger.save(all);
  assert.strictEqual(depLedger.get(testDepId), undefined);
});
