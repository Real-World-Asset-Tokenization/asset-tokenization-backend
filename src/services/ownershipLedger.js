import { ethers } from "ethers";

/**
 * Pure ledger logic (no network): turns an asset's transfer events into an ordered, hash-chained
 * ownership ledger. Kept separate from the chain access so it can be tested on its own.
 *
 * An event is { txHash, blockNumber, logIndex, timestamp, from, to, amount } where amount is a bigint
 * and from/to are addresses. The zero address as `from` is a mint, as `to` a burn.
 */

export const ZERO = ethers.ZeroAddress.toLowerCase();
export const GENESIS_HASH = ethers.ZeroHash;

const coder = ethers.AbiCoder.defaultAbiCoder();

/** Each entry's hash covers the previous hash, so changing or removing any past entry changes every hash after it. */
export function entryHash(prevHash, assetId, e) {
  return ethers.keccak256(
    coder.encode(
      ["bytes32", "uint256", "bytes32", "uint256", "uint256", "address", "address", "uint256"],
      [prevHash, assetId, e.txHash, e.blockNumber, e.logIndex, e.from, e.to, e.amount]
    )
  );
}

export function eventType(from, to) {
  if (from === ZERO) return "Mint";
  if (to === ZERO) return "Burn";
  return "Transfer";
}

/**
 * Replays events in chain order. Returns the entries (each with the balances right after it), the final
 * balances, and any problems found (a transfer that moves more than the sender held means the data is wrong).
 */
export function replayLedger(assetId, events) {
  const ordered = [...events].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const balances = new Map();
  const problems = [];
  const entries = [];
  let prev = GENESIS_HASH;

  const get = (addr) => balances.get(addr) ?? 0n;

  ordered.forEach((raw, i) => {
    const e = { ...raw, from: raw.from.toLowerCase(), to: raw.to.toLowerCase() };
    if (e.from !== ZERO) {
      if (get(e.from) < e.amount) {
        problems.push(`Entry ${i + 1} (${e.txHash}) moves ${e.amount} but ${e.from} held ${get(e.from)}`);
      }
      balances.set(e.from, get(e.from) - e.amount);
    }
    if (e.to !== ZERO) balances.set(e.to, get(e.to) + e.amount);

    const hash = entryHash(prev, assetId, e);
    entries.push({
      seq: i + 1,
      type: eventType(e.from, e.to),
      txHash: e.txHash,
      blockNumber: e.blockNumber,
      logIndex: e.logIndex,
      timestamp: e.timestamp,
      from: e.from,
      to: e.to,
      amount: e.amount,
      fromBalanceAfter: e.from === ZERO ? null : get(e.from),
      toBalanceAfter: e.to === ZERO ? null : get(e.to),
      prevHash: prev,
      hash,
    });
    prev = hash;
  });

  const holders = [...balances.entries()].filter(([, v]) => v > 0n).map(([address, balance]) => ({ address, balance }));
  holders.sort((a, b) => (a.balance === b.balance ? 0 : a.balance > b.balance ? -1 : 1));

  return { entries, holders, headHash: prev, problems };
}

/** Recomputes every hash from the entries alone. Anyone holding the entries can run this to check them. */
export function verifyChain(assetId, entries) {
  let prev = GENESIS_HASH;
  for (const e of entries) {
    if (e.prevHash !== prev) return { valid: false, brokenAt: e.seq };
    const expected = entryHash(prev, assetId, { ...e, amount: BigInt(e.amount) });
    if (expected !== e.hash) return { valid: false, brokenAt: e.seq };
    prev = e.hash;
  }
  return { valid: true, headHash: prev };
}
