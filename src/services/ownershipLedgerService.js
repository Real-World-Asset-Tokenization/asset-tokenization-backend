import { ethers } from "ethers";
import { loadChain } from "./chainContracts.js";
import { queryEvents } from "./queryEvents.js";
import { replayLedger, verifyChain, ZERO } from "./ownershipLedger.js";

/**
 * Ownership tracking and transaction verification in one mechanism. The ledger is rebuilt from the
 * AssetToken's own transfer logs (never from the database), and every holder's rebuilt balance is
 * checked against balanceOf on the chain. A transaction is verified against the same ledger.
 */

// Callers normally omit `chain` and get the configured deployment; tests pass their own connection.
async function withChain(chain, run) {
  const own = chain ?? loadChain();
  try {
    return await run(own);
  } finally {
    if (!chain) own.destroy();
  }
}

const blockTimes = new Map();

// A batch log moves several ids at once, so each id gets its own whole-number position: log index * 1000 + its place in the batch.
const position = (logIndex, sub) => logIndex * 1000 + sub;

async function timestampOf(provider, blockNumber) {
  if (!blockTimes.has(blockNumber)) blockTimes.set(blockNumber, (await provider.getBlock(blockNumber)).timestamp);
  return blockTimes.get(blockNumber);
}

/** Every transfer of one asset, in the shape replayLedger expects. */
async function readTransfers(chain, assetId) {
  const token = chain.assetToken;
  const id = BigInt(assetId);
  const [singles, batches] = await Promise.all([
    queryEvents(token, token.filters.TransferSingle()),
    queryEvents(token, token.filters.TransferBatch()),
  ]);

  const raw = [];
  for (const log of singles) {
    if (log.args.id === id) raw.push({ log, from: log.args.from, to: log.args.to, amount: log.args.value, sub: 0 });
  }
  for (const log of batches) {
    log.args.ids.forEach((tokenId, i) => {
            if (tokenId === id) raw.push({ log, from: log.args.from, to: log.args.to, amount: log.args.values[i], sub: i });
    });
  }

  return Promise.all(
    raw.map(async ({ log, from, to, amount, sub }) => ({
      txHash: log.transactionHash,
      blockNumber: log.blockNumber,
      logIndex: position(log.index, sub),
      timestamp: await timestampOf(chain.provider, log.blockNumber),
      from,
      to,
      amount,
    }))
  );
}

const asText = (entry) => ({ ...entry, amount: entry.amount.toString(),
  fromBalanceAfter: entry.fromBalanceAfter?.toString() ?? null, toBalanceAfter: entry.toBalanceAfter?.toString() ?? null });

/** Full ledger for one asset: entries, holders with on-chain checks, and an overall verdict. */
export function getAssetLedger(assetId, chainOverride) {
  return withChain(chainOverride, (chain) => buildLedger(chain, assetId));
}

async function buildLedger(chain, assetId) {
  {
    const id = BigInt(assetId);
    const [events, supply, tokenized] = await Promise.all([
      readTransfers(chain, assetId),
      chain.assetToken.totalShares(id),
      chain.assetToken.isTokenized(id),
    ]);
    const ledger = replayLedger(assetId, events);

    const holders = await Promise.all(
      ledger.holders.map(async (h) => {
        const onChain = await chain.assetToken.balanceOf(h.address, id);
        return {
          address: h.address,
          balance: h.balance.toString(),
          onChainBalance: onChain.toString(),
          verified: onChain === h.balance,
          percent: supply > 0n ? Number((h.balance * 1000000n) / supply) / 10000 : 0,
        };
      })
    );

    const ledgerTotal = ledger.holders.reduce((sum, h) => sum + h.balance, 0n);
    const checks = {
      balancesMatchChain: holders.every((h) => h.verified),
      supplyConserved: tokenized ? ledgerTotal === supply : ledgerTotal === 0n,
      hashChainValid: verifyChain(assetId, ledger.entries.map(asText)).valid,
      noOverspend: ledger.problems.length === 0,
    };

    return {
      assetId: Number(assetId),
      chainId: chain.chainId,
      tokenContract: chain.addresses.AssetToken,
      isTokenized: tokenized,
      totalShares: supply.toString(),
      holderCount: holders.length,
      transactionCount: ledger.entries.length,
      headHash: ledger.headHash,
      verified: Object.values(checks).every(Boolean),
      checks,
      problems: ledger.problems,
      holders,
      entries: ledger.entries.map(asText),
    };
  }
}

/** One wallet's balance and its own transactions for an asset, taken from the verified ledger. */
export async function getWalletHistory(assetId, wallet, chain) {
  const address = ethers.getAddress(wallet).toLowerCase();
  const ledger = await getAssetLedger(assetId, chain);
  const holder = ledger.holders.find((h) => h.address === address);
  return {
    assetId: ledger.assetId,
    wallet: address,
    balance: holder?.balance ?? "0",
    onChainBalance: holder?.onChainBalance ?? "0",
    verified: holder ? holder.verified && ledger.verified : ledger.verified,
    percent: holder?.percent ?? 0,
    entries: ledger.entries.filter((e) => e.from === address || e.to === address),
  };
}

/** Checks a transaction on the chain and against the ledger: did it happen, did it move tokens, is it recorded. */
export function verifyTransaction(txHash, chainOverride) {
  return withChain(chainOverride, (chain) => checkTransaction(chain, txHash));
}

async function checkTransaction(chain, txHash) {
  {
    const receipt = await chain.provider.getTransactionReceipt(txHash);
    if (!receipt) return { found: false, txHash };

    const tokenAddress = chain.addresses.AssetToken.toLowerCase();
    const moves = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== tokenAddress) continue;
      let parsed;
      try { parsed = chain.assetToken.interface.parseLog(log); } catch { continue; }
      if (parsed?.name === "TransferSingle") {
        moves.push({ logIndex: log.index, assetId: parsed.args.id, from: parsed.args.from, to: parsed.args.to, amount: parsed.args.value });
      } else if (parsed?.name === "TransferBatch") {
        parsed.args.ids.forEach((id, i) =>
          moves.push({ logIndex: position(log.index, i), assetId: id, from: parsed.args.from, to: parsed.args.to, amount: parsed.args.values[i] }));
      }
    }

    const latest = await chain.provider.getBlockNumber();
    const timestamp = await timestampOf(chain.provider, receipt.blockNumber);
    const ledgers = new Map();
    const transfers = [];
    for (const m of moves) {
      const key = m.assetId.toString();
      if (!ledgers.has(key)) ledgers.set(key, await buildLedger(chain, key));
      const ledger = ledgers.get(key);
      const entry = ledger.entries.find((e) => e.txHash === receipt.hash && e.logIndex === m.logIndex);
      transfers.push({
        assetId: Number(m.assetId),
        type: entry?.type ?? (m.from.toLowerCase() === ZERO ? "Mint" : m.to.toLowerCase() === ZERO ? "Burn" : "Transfer"),
        from: m.from.toLowerCase(),
        to: m.to.toLowerCase(),
        amount: m.amount.toString(),
        recorded: Boolean(entry),
        ledgerSeq: entry?.seq ?? null,
        entryHash: entry?.hash ?? null,
        ledgerVerified: ledger.verified,
      });
    }

    return {
      found: true,
      txHash: receipt.hash,
      chainId: chain.chainId,
      success: receipt.status === 1,
      blockNumber: receipt.blockNumber,
      timestamp,
      confirmations: latest - receipt.blockNumber + 1,
      sender: receipt.from.toLowerCase(),
      touchesAssetToken: moves.length > 0,
      transfers,
      verified: receipt.status === 1 && moves.length > 0 && transfers.every((t) => t.recorded && t.ledgerVerified),
    };
  }
}
