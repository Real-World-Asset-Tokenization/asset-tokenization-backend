import express from "express";
import { ethers } from "ethers";
import { Asset } from "../models/Asset.js";
import User from "../models/User.js";
import { GovernanceVote } from "../models/GovernanceVote.js";
import { protect, authorize } from "../middleware/auth.js";
import { requireDatabase } from "../middleware/requireDatabase.js";
import { loadChain, GOVERNANCE_VOTE_TYPES, governanceDomain } from "../services/chainContracts.js";
import gasAnalyticsService from "../services/GasAnalyticsService.js";

// Token holders vote on decisions about a property. Proposals and finalizing happen from the user's own
// wallet on-chain; this API lists them and lets a holder vote for free with a signature.
const router = express.Router();
router.use(requireDatabase);

const STATUS = ["Active", "Passed", "Rejected", "Executed"];
const RELAY_BATCH = 100;
// Stop taking signed votes about an hour before the end, so there is time to submit them.
const SIGNING_CUTOFF_BLOCKS = 300;

const sameAddress = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const fail = (status, message) => Object.assign(new Error(message), { status });

const wrap = (handler, { withSigner = false } = {}) => async (req, res) => {
  let chain;
  try {
    chain = loadChain({ withSigner });
    if (!chain.governance) throw fail(503, "Governance is not deployed on this network.");
    await handler(req, res, chain);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.shortMessage || err.reason || err.message });
  } finally {
    chain?.destroy();
  }
};

// The first governance contract had no signed voting. Until it is replaced, only on-chain votes work.
const supportsSignedVotes = (chain) => Boolean(chain.governance.interface.getFunction("castVotesBySig"));
const requireSignedVotes = (chain) => {
  if (!supportsSignedVotes(chain)) throw fail(409, "Free signed voting needs the new governance contract.");
};

const pendingFilter = (chain, proposalId) => ({
  governance: chain.addresses.AssetGovernance.toLowerCase(),
  proposalId,
  relayed: false,
});

async function readProposal(chain, proposalId) {
  const next = Number(await chain.governance.nextProposalId());
  if (!Number.isSafeInteger(proposalId) || proposalId < 1 || proposalId >= next) throw fail(404, "Proposal not found");
  return chain.governance.getProposal(proposalId);
}

async function describe(chain, p, currentBlock) {
  const assetId = Number(p.assetId);
  const proposalId = Number(p.proposalId);
  const assetDoc = await Asset.findOne({ $or: [{ blockchainAssetId: assetId }, { assetId }] });
  const [totalShares, pendingSignedVotes] = await Promise.all([
    chain.assetToken.totalShares(assetId).then(Number),
    GovernanceVote.countDocuments(pendingFilter(chain, proposalId)),
  ]);
  const yesVotes = Number(p.yesVotes);
  const noVotes = Number(p.noVotes);
  const abstainVotes = Number(p.abstainVotes);
  const endBlock = Number(p.endBlock);
  const open = !p.finalized && currentBlock <= endBlock;
  const decided = yesVotes * 2 > totalShares || noVotes * 2 >= totalShares;
  return {
    proposalId,
    assetId,
    assetName: assetDoc?.name || assetDoc?.assetName || `Asset #${assetId}`,
    proposer: p.proposer,
    description: p.description,
    statusLabel: STATUS[Number(p.status)],
    finalized: p.finalized,
    open,
    // Can be finalized now: voting is over, or the result can no longer change.
    finalizable: !p.finalized && (currentBlock > endBlock || decided),
    signingOpen: open && supportsSignedVotes(chain) && currentBlock <= endBlock - SIGNING_CUTOFF_BLOCKS,
    endBlock,
    yesVotes,
    noVotes,
    abstainVotes,
    totalShares,
    pendingSignedVotes,
  };
}

/** GET /api/governance : every proposal on the chain, newest first. */
router.get("/", wrap(async (req, res, chain) => {
  const [next, currentBlock] = await Promise.all([chain.governance.nextProposalId(), chain.provider.getBlockNumber()]);
  const data = [];
  for (let id = Number(next) - 1; id >= 1; id--) {
    data.push(await describe(chain, await chain.governance.getProposal(id), currentBlock));
  }
  res.json({ success: true, count: data.length, currentBlock, signedVoting: supportsSignedVotes(chain), data });
}));

/** GET /api/governance/:proposalId?address= : one proposal, plus the given wallet's voting power and vote. */
router.get("/:proposalId", wrap(async (req, res, chain) => {
  const proposalId = Number(req.params.proposalId);
  const proposal = await readProposal(chain, proposalId);
  const data = await describe(chain, proposal, await chain.provider.getBlockNumber());

  const { address } = req.query;
  let viewer = null;
  if (address && ethers.isAddress(address)) {
    const [hasVoted, weight, signed] = await Promise.all([
      chain.governance.hasVoted(proposalId, address),
      chain.assetToken.balanceOfAtSnapshot(address, proposal.assetId, proposal.snapshotId),
      GovernanceVote.findOne({ governance: chain.addresses.AssetGovernance.toLowerCase(), proposalId, voter: address.toLowerCase() }).lean(),
    ]);
    const choice = hasVoted ? Number(await chain.governance.voteChoice(proposalId, address)) : null;
    viewer = {
      votingWeight: Number(weight),
      hasVotedOnChain: hasVoted,
      choice,
      signedVote: signed ? { support: signed.support, relayed: signed.relayed } : null,
    };
  }
  res.json({ success: true, data, viewer });
}));

/** POST /api/governance/:proposalId/votes : stores a vote the holder signed, so the holder pays no gas. */
router.post("/:proposalId/votes", protect, wrap(async (req, res, chain) => {
  requireSignedVotes(chain);
  const proposalId = Number(req.params.proposalId);
  const support = Number(req.body?.support);
  const signature = req.body?.signature;
  if (![1, 2, 3].includes(support) || !signature) throw fail(400, "support (1, 2 or 3) and signature are required");

  const proposal = await readProposal(chain, proposalId);
  const currentBlock = await chain.provider.getBlockNumber();
  if (proposal.finalized || currentBlock > Number(proposal.endBlock)) throw fail(400, "Voting has ended");
  if (currentBlock > Number(proposal.endBlock) - SIGNING_CUTOFF_BLOCKS) {
    throw fail(400, "Voting ends too soon for a free vote. Vote on-chain instead.");
  }

  const voter = ethers.verifyTypedData(governanceDomain(chain), GOVERNANCE_VOTE_TYPES, { proposalId, support }, signature);
  const user = await User.findById(req.user.userId);
  if (!user?.walletAddress || !sameAddress(user.walletAddress, voter)) {
    throw fail(403, "Sign the vote with the wallet linked to your account");
  }
  if (await chain.governance.hasVoted(proposalId, voter)) throw fail(400, "This wallet has already voted");
  const weight = await chain.assetToken.balanceOfAtSnapshot(voter, proposal.assetId, proposal.snapshotId);
  if (weight === 0n) throw fail(400, "This wallet held no tokens when the proposal was made");

  const record = { governance: chain.addresses.AssetGovernance.toLowerCase(), proposalId, voter: voter.toLowerCase() };
  const duplicate = "You have already signed a vote for this proposal";
  if (await GovernanceVote.exists(record)) throw fail(400, duplicate);
  try {
    await GovernanceVote.create({ ...record, support, signature });
  } catch (err) {
    if (err.code === 11000) throw fail(400, duplicate);
    throw err;
  }
  res.status(201).json({ success: true, message: "Vote recorded. The platform will submit it for you with no gas cost to you." });
}));

// ---------------------------------------------------------------- admin actions

const adminOnly = [protect, authorize("admin")];

/** Sends every waiting signed vote to the chain. Nothing is sent once voting is over: it would not count. */
async function relayPending(chain, proposalId, proposal) {
  const result = { relayed: 0, counted: 0, txHashes: [] };
  if (proposal.finalized || (await chain.provider.getBlockNumber()) >= Number(proposal.endBlock)) return result;

  const pending = await GovernanceVote.find(pendingFilter(chain, proposalId)).sort({ createdAt: 1 });
  for (let i = 0; i < pending.length; i += RELAY_BATCH) {
    const batch = pending.slice(i, i + RELAY_BATCH);
    const supports = batch.map((v) => v.support);
    const signatures = batch.map((v) => v.signature);
    const counted = Number(await chain.governance.castVotesBySig.staticCall(proposalId, supports, signatures));
    const receipt = await (await chain.governance.castVotesBySig(proposalId, supports, signatures)).wait();
    await gasAnalyticsService.recordPlatformReceipt(receipt, "GovernanceVoteRelay", { assetId: Number(proposal.assetId) });
    await GovernanceVote.updateMany({ _id: { $in: batch.map((v) => v._id) } }, { relayed: true, relayTxHash: receipt.hash });
    result.relayed += batch.length;
    result.counted += counted;
    result.txHashes.push(receipt.hash);
  }
  return result;
}

router.post("/:proposalId/relay-votes", ...adminOnly, wrap(async (req, res, chain) => {
  requireSignedVotes(chain);
  const proposalId = Number(req.params.proposalId);
  const result = await relayPending(chain, proposalId, await readProposal(chain, proposalId));
  res.json({ success: true, ...result });
}, { withSigner: true }));

/** Submits waiting votes, then finalizes if the contract allows it (voting over, or the result already certain). */
router.post("/:proposalId/finalize", ...adminOnly, wrap(async (req, res, chain) => {
  const proposalId = Number(req.params.proposalId);
  const before = await readProposal(chain, proposalId);
  if (before.finalized) throw fail(400, "This proposal is already finalized");
  if (supportsSignedVotes(chain)) await relayPending(chain, proposalId, before);

  const state = await describe(chain, await chain.governance.getProposal(proposalId), await chain.provider.getBlockNumber());
  if (!state.finalizable) throw fail(400, "Voting is still open and the result is not certain yet");

  const receipt = await (await chain.governance.finalizeProposal(proposalId)).wait();
  await gasAnalyticsService.recordPlatformReceipt(receipt, "GovernanceFinalize", { assetId: state.assetId });
  const after = await chain.governance.getProposal(proposalId);
  res.json({ success: true, txHash: receipt.hash, status: STATUS[Number(after.status)] });
}, { withSigner: true }));

export default router;
