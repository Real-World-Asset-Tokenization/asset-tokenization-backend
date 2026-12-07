import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ethers } from "ethers";

/**
 * Event history searches. On Sepolia the free Alchemy plan only searches 10 blocks at a time, so
 * history is read from LOGS_RPC_URL (a public server by default) in pieces of up to 50,000 blocks.
 * Other chains (local Hardhat) are searched through the contract's own connection.
 */
const DEFAULT_CONTRACTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../contracts/deployedContracts.json");
const DEFAULT_LOGS_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
const SEPOLIA_CHAIN_ID = 11155111n;
const SEPOLIA_BLOCK_SECONDS = 12;
const MARGIN_BLOCKS = 1000;
const MAX_RANGE = 50000;

let logsProvider = null;

async function historySource(contract) {
  const own = contract.runner.provider || contract.runner;
  const { chainId } = await own.getNetwork();
  if (chainId !== SEPOLIA_CHAIN_ID) return { source: contract, provider: own, sepolia: false };
  logsProvider ||= new ethers.JsonRpcProvider(process.env.LOGS_RPC_URL || DEFAULT_LOGS_RPC_URL, SEPOLIA_CHAIN_ID, { staticNetwork: true });
  return { source: contract.connect(logsProvider), provider: logsProvider, sepolia: true };
}

// A block safely before the contracts were deployed. Counting 12 seconds per block can only
// reach further back than needed (some slots are empty), never skip past the deployment.
function firstSepoliaBlock(latest) {
  const data = JSON.parse(fs.readFileSync(process.env.DEPLOYED_CONTRACTS_FILE || DEFAULT_CONTRACTS_FILE, "utf8"));
  const deployed = Date.parse(data.firstDeployedAt || data.deployedAt);
  if (!deployed) return 0;
  const age = Math.ceil((Date.now() - deployed) / 1000 / SEPOLIA_BLOCK_SECONDS);
  return Math.max(0, latest - age - MARGIN_BLOCKS);
}

/** The newest block the history server knows, which can be slightly behind the main connection. */
export async function latestEventBlock(contract) {
  const { provider } = await historySource(contract);
  return provider.getBlockNumber();
}

/** Same result as contract.queryFilter(filter), from fromBlock (or the deployment) to toBlock (or now). */
export async function queryEvents(contract, filter, fromBlock = 0, toBlock) {
  const { source, provider, sepolia } = await historySource(contract);
  if (!sepolia) return source.queryFilter(filter, fromBlock, toBlock ?? "latest");

  const latest = toBlock ?? (await provider.getBlockNumber());
  const ranges = [];
  for (let from = Math.max(fromBlock, firstSepoliaBlock(latest)); from <= latest; from += MAX_RANGE) {
    ranges.push([from, Math.min(from + MAX_RANGE - 1, latest)]);
  }
  // One retry: public servers sometimes drop a connection.
  const read = ([from, to]) => source.queryFilter(filter, from, to).catch(() => source.queryFilter(filter, from, to));
  const pages = await Promise.all(ranges.map(read));
  return pages.flat();
}
