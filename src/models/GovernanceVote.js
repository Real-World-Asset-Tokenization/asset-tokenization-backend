import mongoose from "mongoose";

// A governance vote a holder signed off-chain (EIP-712). The platform submits pending votes in one batch transaction.
const governanceVoteSchema = new mongoose.Schema(
  {
    // Proposal ids restart at 1 when the governance contract is redeployed.
    governance: { type: String, required: true, lowercase: true },
    proposalId: { type: Number, required: true },
    voter: { type: String, required: true, lowercase: true },
    support: { type: Number, enum: [1, 2, 3], required: true }, // 1 = yes, 2 = no, 3 = abstain
    signature: { type: String, required: true },
    relayed: { type: Boolean, default: false },
    relayTxHash: { type: String },
  },
  { timestamps: true }
);

governanceVoteSchema.index({ governance: 1, proposalId: 1, voter: 1 }, { unique: true });

export const GovernanceVote = mongoose.models.GovernanceVote || mongoose.model("GovernanceVote", governanceVoteSchema);
