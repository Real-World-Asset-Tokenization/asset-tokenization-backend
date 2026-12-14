import { ethers } from "ethers";
import { Notification, SaleStage } from "../models/Notification.js";
import { queryEvents } from "./queryEvents.js";

/**
 * Saves a message for the buyer and for every token holder when a property-sale offer reaches a new
 * stage. It compares each offer's current stage with the stages already recorded, so it catches every
 * way a stage can change (platform actions and on-chain calls alike) and sends each message once.
 */

/** The stage of a described offer; "Complete" once the tokens are all with the buyer. */
export const stageOf = (offer) => (offer.tokensDelivered ? "Complete" : offer.statusLabel);

const usd = (n) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

/** [title, body] for the buyer or a holder at this stage, or undefined when there is nothing to say. */
export function messageFor(offer, role) {
  const name = offer.assetName || `Property #${offer.assetId}`;
  const buyer = {
    Voting: [`Holders are voting on your offer for ${name}`, `Your ${usd(offer.price)} stays in escrow while they decide.`],
    Approved: [`Holders approved your offer for ${name}`, "The platform now has to confirm the legal transfer."],
    Settled: [`The platform confirmed the sale of ${name}`, "Your tokens are being moved to your wallet."],
    Complete: [`${name} is yours`, "All tokens are now in your wallet."],
    Rejected: [`Holders rejected your offer for ${name}`, "Open Property Sales to take your escrowed money back."],
    Cancelled: [`Your offer for ${name} was cancelled`, "Your escrowed money was returned."],
  };
  const holder = {
    Approved: [`Holders approved the sale of ${name}`, "The platform is confirming the legal transfer."],
    Settled: [`The sale of ${name} was confirmed by the platform`, "Your profit is ready to claim in Property Sales."],
    Complete: [`The sale of ${name} is complete`, "All tokens moved to the buyer. Claim your profit in Property Sales if you have not yet."],
    Rejected: [`The sale of ${name} was rejected`, "Nothing changes. You keep your tokens."],
    Cancelled: [`The offer for ${name} was cancelled`, "Nothing changes for your tokens."],
  };
  return (role === "buyer" ? buyer : holder)[stageOf(offer)];
}

/**
 * Everyone who held tokens of the asset when voting opened, with their snapshot balance, largest first.
 * Tokens can arrive one property at a time or in a batch; both kinds of receiver are included.
 */
export async function snapshotHolders(chain, offer) {
  const assetId = BigInt(offer.assetId);
  const [single, batches] = await Promise.all([
    queryEvents(chain.assetToken, chain.assetToken.filters.TransferSingle()),
    queryEvents(chain.assetToken, chain.assetToken.filters.TransferBatch()),
  ]);
  const candidates = new Set();
  for (const log of single) {
    if (log.args.id === assetId && log.args.to !== ethers.ZeroAddress) candidates.add(log.args.to);
  }
  for (const log of batches) {
    if (log.args.to !== ethers.ZeroAddress && log.args[3].includes(assetId)) candidates.add(log.args.to); // args[3] = ids
  }
  const holders = [];
  for (const address of candidates) {
    const balance = await chain.assetToken.balanceOfAtSnapshot(address, assetId, offer.snapshotId);
    if (balance > 0n) holders.push({ address, balance });
  }
  holders.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
  return holders;
}

async function fanOut(chain, offer) {
  const stage = stageOf(offer);
  const recipients = new Map(); // wallet -> role
  if (offer.snapshotId > 0 && stage !== "Voting") {
    // Holders only hear about stages after voting opened (they were never part of an offer cancelled before that).
    for (const h of await snapshotHolders(chain, offer)) recipients.set(h.address.toLowerCase(), "holder");
  }
  recipients.set(String(offer.buyer).toLowerCase(), "buyer"); // the buyer is told even if they also hold tokens

  const docs = [];
  for (const [recipient, role] of recipients) {
    const msg = messageFor(offer, role);
    if (msg) docs.push({ recipient, type: "sale", offerId: offer.offerId, stage, title: msg[0], body: msg[1], link: "/sales" });
  }
  if (docs.length) await Notification.insertMany(docs, { ordered: false }).catch((err) => { if (err.code !== 11000 && !err.writeErrors) throw err; });
}

/**
 * Sends the messages for any offer whose stage has not been recorded yet. `offers` are described
 * offers (see describeOffer in saleRoutes). Never throws: a failure here must not break the request.
 */
export async function syncSaleNotifications(chain, offers) {
  try {
    const known = new Set((await SaleStage.find({ offerId: { $in: offers.map((o) => o.offerId) } }).lean()).map((s) => `${s.offerId}:${s.stage}`));
    for (const offer of offers) {
      const stage = stageOf(offer);
      if (stage === "None" || stage === "Pending" || known.has(`${offer.offerId}:${stage}`)) continue;
      // Claim the stage first so two requests at the same time do not both send the messages.
      const claimed = await SaleStage.updateOne({ offerId: offer.offerId, stage }, { $setOnInsert: { offerId: offer.offerId, stage } }, { upsert: true });
      if (!claimed.upsertedCount) continue;
      try {
        await fanOut(chain, offer);
      } catch (err) {
        await SaleStage.deleteOne({ offerId: offer.offerId, stage }); // try again on the next sync
        throw err;
      }
    }
  } catch (err) {
    console.error("[sale notifications] sync failed:", err.message);
  }
}
