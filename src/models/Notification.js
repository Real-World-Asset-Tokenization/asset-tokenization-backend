import mongoose from "mongoose";

// A message for one wallet (a buyer or a token holder), kept until they read it.
const notificationSchema = new mongoose.Schema(
  {
    recipient: { type: String, required: true, lowercase: true, index: true }, // wallet address
    type: { type: String, required: true }, // e.g. "sale"
    offerId: { type: Number, index: true },
    stage: { type: String }, // the sale stage this message is about
    title: { type: String, required: true },
    body: { type: String, default: "" },
    link: { type: String, default: "" },
    readAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One message per wallet per offer stage, so a re-run can never send it twice.
notificationSchema.index({ recipient: 1, offerId: 1, stage: 1 }, { unique: true, sparse: true });

export const Notification = mongoose.models.Notification || mongoose.model("Notification", notificationSchema);

// Marks that the messages for an offer stage were already sent (or are being sent by one process).
const saleStageSchema = new mongoose.Schema({
  offerId: { type: Number, required: true },
  stage: { type: String, required: true },
}, { timestamps: true });
saleStageSchema.index({ offerId: 1, stage: 1 }, { unique: true });

export const SaleStage = mongoose.models.SaleStage || mongoose.model("SaleStage", saleStageSchema);
