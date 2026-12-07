// End-to-end test of token-holder governance (on-chain proposal, signed votes relayed in one batch,
// finalizing) through the real API routes.
//
//   npm run test:governance
//
// Uses its own Hardhat node (port 8547) with freshly deployed contracts and an in-memory MongoDB,
// so it never touches the demo chain or the Azure database.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import governanceRoutes from "../src/routes/governanceRoutes.js";
import User from "../src/models/User.js";
import gasAnalyticsService from "../src/services/GasAnalyticsService.js";
import { GOVERNANCE_VOTE_TYPES } from "../src/services/chainContracts.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RPC = "http://127.0.0.1:8547";
// Standard Hardhat accounts (public test keys).
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  holderA: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  holderB: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  stranger: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  issuer: "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
};

let node, mongo, server, base, provider, wallets, token, governance, contractsCfg, chainId, contractsFile;
const tokens = {};

const artifact = (name) => JSON.parse(fs.readFileSync(path.join(root, `blockchain/artifacts/contracts/${name}.sol/${name}.json`), "utf8"));
async function deploy(name, signer, ...args) {
  const a = artifact(name);
  const contract = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
  await contract.waitForDeployment();
  contractsCfg[name] = { address: await contract.getAddress(), abi: a.abi };
  return contract;
}

async function api(method, url, { as, body } = {}) {
  const headers = {};
  if (as) headers.Authorization = `Bearer ${tokens[as]}`;
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", "8547"], { cwd: path.join(root, "blockchain"), shell: true });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Hardhat node did not start")), 90000);
    node.stdout.on("data", (d) => { if (String(d).includes("Started HTTP")) { clearTimeout(t); resolve(); } });
    node.on("exit", (code) => reject(new Error(`Hardhat node exited (${code}). Is port 8547 free?`)));
  });
  provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1 });
  wallets = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, new ethers.Wallet(v, provider)]));
  chainId = Number((await provider.getNetwork()).chainId);
  const d = wallets.deployer;

  // Hotel: 1,000 tokens. Owner keeps 500, A 350, B 150.
  contractsCfg = {};
  const registry = await deploy("AssetRegistry", d);
  token = await deploy("AssetToken", d, contractsCfg.AssetRegistry.address);
  await (await registry.setAssetTokenContract(contractsCfg.AssetToken.address)).wait();
  await deploy("MockPaymentToken", d, "Mock USD", "mUSD", 6);
  await deploy("TokenMarketplace", d, contractsCfg.AssetToken.address, d.address, 100);
  await deploy("PropertySale", d, contractsCfg.AssetToken.address);
  governance = await deploy("AssetGovernance", d, contractsCfg.AssetToken.address);
  await (await token.setAuthorizedCaller(contractsCfg.AssetGovernance.address, true)).wait();
  await (await registry.connect(wallets.issuer).registerAsset("Hotel", "HTL", "ipfs://hotel", "0xdeed", 10_000_000n, 1000n)).wait();
  await (await registry.approveAsset(1)).wait();
  await (await token.tokenizeAsset(1, wallets.issuer.address)).wait();
  for (const [k, n] of [["holderA", 350n], ["holderB", 150n]]) {
    await (await token.connect(wallets.issuer).safeTransferFrom(wallets.issuer.address, wallets[k].address, 1, n, "0x")).wait();
  }

  contractsFile = path.join(os.tmpdir(), `governance-test-contracts-${process.pid}.json`);
  fs.writeFileSync(contractsFile, JSON.stringify({ chainId, contracts: contractsCfg }));
  process.env.DEPLOYED_CONTRACTS_FILE = contractsFile;
  process.env.BLOCKCHAIN_RPC_URL = RPC;
  process.env.DEPLOYER_PRIVATE_KEY = KEYS.deployer;
  process.env.JWT_SECRET = "governance-test-secret";

  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const make = async (key, role, wallet) => {
    const u = await User.create({ name: key, email: `${key}@test.lk`, password: "secret123", role, walletAddress: wallet?.toLowerCase() });
    tokens[key] = jwt.sign({ userId: String(u._id), role }, process.env.JWT_SECRET);
  };
  await make("owner", "asset_owner", wallets.issuer.address);
  for (const k of ["holderA", "holderB", "stranger"]) await make(k, "investor", wallets[k].address);
  await make("admin", "admin", null);

  const app = express();
  app.use(express.json());
  app.use("/api/governance", governanceRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await mongoose.disconnect().catch(() => {});
  await mongo?.stop();
  provider?.destroy();
  if (contractsFile) fs.rmSync(contractsFile, { force: true });
  if (node?.pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(node.pid), "/T", "/F"]);
    else node.kill("SIGTERM");
  }
});

describe("Property governance", () => {
  const domain = () => ({ name: "AssetGovernance", version: "1", chainId, verifyingContract: contractsCfg.AssetGovernance.address });
  const sign = (key, proposalId, support) => wallets[key].signTypedData(domain(), GOVERNANCE_VOTE_TYPES, { proposalId, support });
  const vote = async (as, proposalId, support, signer = as === "owner" ? "issuer" : as) =>
    api("POST", `/api/governance/${proposalId}/votes`, { as, body: { support, signature: await sign(signer, proposalId, support) } });

  it("a holder's proposal appears in the list", async () => {
    await (await governance.connect(wallets.holderB).createProposal(1, "Renovate the hotel", 7200)).wait();
    const list = await api("GET", "/api/governance");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.signedVoting, true);
    assert.equal(list.body.count, 1);
    const p = list.body.data[0];
    assert.equal(p.description, "Renovate the hotel");
    assert.equal(p.statusLabel, "Active");
    assert.equal(p.open, true);
    assert.equal(p.signingOpen, true);
    assert.equal(p.finalizable, false);
  });

  it("holders vote for free; forged, repeated and token-less votes are refused", async () => {
    assert.equal((await vote("holderA", 1, 1)).status, 201);
    assert.equal((await vote("holderB", 1, 2)).status, 201);
    assert.equal((await vote("holderA", 1, 1)).status, 400);
    assert.equal((await vote("stranger", 1, 1)).status, 400);
    assert.equal((await vote("owner", 1, 1, "stranger")).status, 403);
    assert.equal((await vote("owner", 9, 1)).status, 404);

    const detail = await api("GET", `/api/governance/1?address=${wallets.holderA.address}`);
    assert.equal(detail.body.data.pendingSignedVotes, 2);
    assert.equal(detail.body.viewer.votingWeight, 350);
    assert.equal(detail.body.viewer.signedVote.support, 1);
  });

  it("only the admin can submit them, in one transaction", async () => {
    assert.equal((await api("POST", "/api/governance/1/relay-votes", { as: "holderA" })).status, 403);
    const res = await api("POST", "/api/governance/1/relay-votes", { as: "admin" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.counted, 2);
    assert.equal(res.body.txHashes.length, 1);
    const p = (await api("GET", "/api/governance/1")).body.data;
    assert.equal(p.yesVotes, 350);
    assert.equal(p.noVotes, 150);
    assert.equal(p.pendingSignedVotes, 0);
  });

  it("the admin cannot end it while the result can still change", async () => {
    const res = await api("POST", "/api/governance/1/finalize", { as: "admin" });
    assert.equal(res.status, 400);
    assert.equal((await api("GET", "/api/governance/1")).body.data.statusLabel, "Active");
  });

  it("once yes passes half of all tokens, finalizing submits the waiting vote first and passes", async () => {
    assert.equal((await vote("owner", 1, 1)).status, 201);
    const res = await api("POST", "/api/governance/1/finalize", { as: "admin" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "Passed");
    const p = (await api("GET", "/api/governance/1")).body.data;
    assert.equal(p.yesVotes, 850);
    assert.equal(p.open, false);
    assert.equal((await vote("holderA", 1, 1)).status, 400);
  });

  it("close to the end a free vote is refused, so it is not signed and then lost", async () => {
    await (await governance.connect(wallets.holderA).createProposal(1, "Change the manager", 100)).wait();
    const res = await vote("holderA", 2, 1);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /on-chain/);
    assert.equal((await api("GET", "/api/governance/2")).body.data.signingOpen, false);
  });

  it("gas is recorded as governance, not as property-sale voting", async () => {
    await gasAnalyticsService.syncChain();
    const summary = await gasAnalyticsService.getGasAnalyticsSummary();
    for (const name of ["GovernanceProposal", "GovernanceVoteRelay", "GovernanceFinalize"]) {
      assert.ok(summary.operations[name]?.count >= 1, `${name} recorded`);
    }
    assert.equal(summary.operations.SaleVoteRelay, undefined);
  });
});
