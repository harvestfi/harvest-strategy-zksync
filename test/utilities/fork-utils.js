// Helpers for tests that run against a local mainnet fork (`npx hardhat fork` + `--network local`).
// Nothing here needs a private key: accounts are impersonated on the fork node.
const hre = require("hardhat");
const { Contract, toBeHex } = require("ethers");

const provider = () => hre.zksyncEthers.provider;

// keccak256("eip1967.strategyStorage.nextImplementationTimestamp") - 1, see BaseUpgradeableStrategyStorage
const NEXT_IMPLEMENTATION_TIMESTAMP_SLOT = "0x414c5263b05428f1be1bfa98e25407cc78dd031d0d3cd2a2e3d63b488804f22e";

async function assertLocalFork() {
  const url = hre.network.config.url || "";
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
    throw new Error(`This test impersonates accounts and must run on a local fork (--network local), not on ${hre.network.name}`);
  }
}

async function impersonate(address) {
  await assertLocalFork();
  await provider().send("anvil_impersonateAccount", [address]);
  await provider().send("anvil_setBalance", [address, "0x56BC75E2D63100000"]); // 100 ETH for gas
  return address;
}

// Sends `contract.method(...args)` from an impersonated account and waits for the receipt.
// Throws (with the node's revert data attached) if the call would revert.
async function sendAs(from, contract, method, args = []) {
  await impersonate(from);
  const data = contract.interface.encodeFunctionData(method, args);
  const to = contract.target;
  // dry run first so a revert surfaces with its reason instead of a failed receipt
  await provider().call({ from, to, data });
  const hash = await provider().send("eth_sendTransaction", [{ from, to, data, gas: "0x1C9C380" }]);
  for (let i = 0; i < 100; i++) {
    const receipt = await provider().getTransactionReceipt(hash);
    if (receipt) {
      if (receipt.status !== 1) {
        throw new Error(`${method} from ${from} was mined with status ${receipt.status}`);
      }
      return receipt;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`No receipt for ${method} (${hash})`);
}

// Returns the revert data of `contract.method(...args)` called from `from`, or null if it succeeds.
async function revertData(from, contract, method, args = []) {
  try {
    await provider().call({ from, to: contract.target, data: contract.interface.encodeFunctionData(method, args) });
    return null;
  } catch (e) {
    // ethers puts the node's revert data in different places depending on how it decoded the error
    const data = e.data || (e.info && e.info.error && e.info.error.data) || (e.error && e.error.data);
    if (data) {
      return data;
    }
    const match = /"data":\s*"(0x[0-9a-fA-F]*)"/.exec(e.message || "");
    return match ? match[1] : e.message;
  }
}

// Careful: lending markets reject stale oracle prices, so a large jump makes their calls revert.
async function increaseTime(seconds) {
  await provider().send("evm_increaseTime", [seconds]);
  await provider().send("evm_mine", []);
}

const snapshot = () => provider().send("evm_snapshot", []);
const revertTo = (id) => provider().send("evm_revert", [id]);

// Wraps a mocha test so that it runs on its own copy of the fork state.
const isolated = (fn) => async function () {
  const id = await snapshot();
  try {
    await fn.call(this);
  } finally {
    await revertTo(id);
  }
};

const setStorage = (address, slot, value) =>
  provider().send("anvil_setStorageAt", [address, slot, toBeHex(value, 32)]);

// Upgrades a strategy proxy to a freshly deployed `artifactName`, the way governance does it:
// scheduleUpgrade, then upgrade (which also runs finalizeUpgrade). Returns the new implementation.
// The 12h timelock is not waited out with evm_increaseTime: moving the clock makes the lending
// markets' price oracles stale, after which every redeem reverts. The scheduled timestamp is moved
// into the past instead.
async function upgradeStrategy(strategyAddress, artifactName, governance) {
  await assertLocalFork();
  const deployer = await hre.zksyncEthers.getWallet();
  await provider().send("anvil_setBalance", [deployer.address, "0x56BC75E2D63100000"]);
  const factory = await hre.zksyncEthers.getContractFactory(artifactName, deployer);
  const implementation = await factory.deploy();
  await implementation.waitForDeployment();

  const proxy = new Contract(strategyAddress, [
    "function scheduleUpgrade(address)",
    "function upgrade()",
    "function implementation() view returns (address)",
  ], provider());
  await sendAs(governance, proxy, "scheduleUpgrade", [implementation.target]);
  const now = (await provider().getBlock("latest")).timestamp;
  await setStorage(strategyAddress, NEXT_IMPLEMENTATION_TIMESTAMP_SLOT, now - 1);
  await sendAs(governance, proxy, "upgrade");
  if ((await proxy.implementation()) !== implementation.target) {
    throw new Error(`${strategyAddress} was not upgraded to ${implementation.target}`);
  }
  return implementation.target;
}

module.exports = {
  assertLocalFork,
  impersonate,
  sendAs,
  revertData,
  increaseTime,
  snapshot,
  revertTo,
  isolated,
  setStorage,
  upgradeStrategy,
};
