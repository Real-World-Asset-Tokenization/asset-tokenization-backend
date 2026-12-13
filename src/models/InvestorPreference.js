import mongoose from "mongoose";

const investorPreferenceSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },
    budgetLkr: {
      type: Number,
      required: true,
      min: 1,
      max: 500000000,
    },
    locPref: {
      type: String,
      default: "",
      trim: true,
    },
    typePref: {
      type: String,
      default: "",
      trim: true,
    },
    goal: {
      type: String,
      enum: ["income", "growth", "preserve", "mix"],
      default: "mix",
    },
    horizonMonths: {
      type: Number,
      default: 24,
      min: 1,
      max: 600,
    },
    riskAcceptancePct: {
      type: Number,
      default: 20,
      min: 0,
      max: 100,
    },
    liquidityMonths: {
      type: Number,
      default: 36,
      min: 1,
      max: 600,
    },
    experienceYears: {
      type: Number,
      default: 0,
      min: 0,
      max: 80,
    },
    dropReaction: {
      type: String,
      enum: ["sell_all", "sell_some", "hold", "buy_more"],
      default: "hold",
    },
  },
  { timestamps: true }
);

export const InvestorPreference =
  mongoose.models.InvestorPreference ||
  mongoose.model("InvestorPreference", investorPreferenceSchema);

export default InvestorPreference;
