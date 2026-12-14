import test from "node:test";
import assert from "node:assert/strict";
import { replayLedger, verifyChain, ZERO } from "../src/services/ownershipLedger.js";

const ALICE = "0x00000000000000000000000000000000000000a1";
const BOB = "0x00000000000000000000000000000000000000b2";
const tx = (n) => "0x" + String(n).padStart(64, "0");
const ev = (n, from, to, amount) => ({ txHash: tx(n), blockNumber: n, logIndex: 0, timestamp: 1000 + n, from, to, amount: BigInt(amount) });

test("Alice mints 100, sends 20 to Bob: ownership updates and every step is recorded", () => {
  const { entries, holders, problems } = replayLedger(1, [ev(1, ZERO, ALICE, 100), ev(2, ALICE, BOB, 20)]);
  assert.deepEqual(problems, []);
  assert.deepEqual(holders, [{ address: ALICE, balance: 80n }, { address: BOB, balance: 20n }]);
  assert.deepEqual(entries.map((e) => e.type), ["Mint", "Transfer"]);
  assert.equal(entries[1].fromBalanceAfter, 80n);
  assert.equal(entries[1].toBalanceAfter, 20n);
});

test("events are ordered by block, not by the order they arrive", () => {
  const { entries } = replayLedger(1, [ev(2, ALICE, BOB, 20), ev(1, ZERO, ALICE, 100)]);
  assert.deepEqual(entries.map((e) => e.seq), [1, 2]);
  assert.equal(entries[0].type, "Mint");
});

test("a transfer larger than the sender's balance is reported", () => {
  const { problems } = replayLedger(1, [ev(1, ZERO, ALICE, 10), ev(2, ALICE, BOB, 20)]);
  assert.equal(problems.length, 1);
});

test("hash chain verifies, and any edit is detected at the right entry", () => {
  const { entries } = replayLedger(7, [ev(1, ZERO, ALICE, 100), ev(2, ALICE, BOB, 20), ev(3, BOB, ALICE, 5)]);
  const text = entries.map((e) => ({ ...e, amount: e.amount.toString() }));
  assert.equal(verifyChain(7, text).valid, true);

  const tampered = structuredClone(text);
  tampered[1].amount = "2";
  assert.deepEqual(verifyChain(7, tampered), { valid: false, brokenAt: 2 });

  assert.equal(verifyChain(7, text.slice(1)).valid, false); // removing the first entry
  assert.equal(verifyChain(8, text).valid, false); // same entries claimed for another asset
});

test("burns reduce the holder and leave no recipient", () => {
  const { holders, entries } = replayLedger(1, [ev(1, ZERO, ALICE, 10), ev(2, ALICE, ZERO, 4)]);
  assert.deepEqual(holders, [{ address: ALICE, balance: 6n }]);
  assert.equal(entries[1].type, "Burn");
  assert.equal(entries[1].toBalanceAfter, null);
});
