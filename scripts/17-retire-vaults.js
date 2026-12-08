// Winds vaults down: pulls everything out of the strategy into the vault, then sets the vault's
// invest fraction to 0. Holders then withdraw straight from the vault's cash, and a later
// doHardWork no longer pushes the funds back into the strategy.
//
// DRY RUN BY DEFAULT: every call is simulated from the governance address, nothing is sent.
//   npx hardhat run scripts/17-retire-vaults.js --network mainnet
// Send the transactions (the configured account must be governance):
//   EXECUTE=1 npx hardhat run scripts/17-retire-vaults.js --network mainnet
// Rehearse on a fork first (governance is impersonated there, no key needed):
//   npx hardhat fork                                   # in another terminal
//   EXECUTE=1 npx hardhat run scripts/17-retire-vaults.js --network local
//
// ONLY=venus_ZK              restricts the run to some of the entries below.
// KEEP_INVESTING=1           skips the setVaultFractionToInvest(0, ...) step.

const hre = require("hardhat");
const { Contract, Interface, formatUnits } = require("ethers");
const addresses = require("../test/test-config.js");
const { sendAs } = require("../test/utilities/fork-utils.js");

// exit: which strategy call frees the funds.
//   withdrawAllToVault  claims and sells rewards, then moves everything to the vault
//   emergencyExit       skips the reward claim / liquidation (use when that part reverts); the
//                       strategy keeps the underlying and pays withdrawals from its own balance.
//                       Last resort on the deployed lending strategies (Venus, Aave, Reactor):
//                       afterwards withdrawAllToVault and the last holder's full withdrawal
//                       revert, and that holder has to leave one share-wei behind.
const VAULTS = [
  // Venus froze vZK_Core (mint + borrow paused): partial withdrawals and hard works revert with
  // ActionPaused(vZK, MINT) until the funds sit in the vault.
  { id: "venus_ZK", vault: "0xC0f64503dd4bF86b44b61b2Cb5fbD66D0f8832De", exit: "withdrawAllToVault" },
];

const VAULT_ABI = [
  "function strategy() view returns (address)",
  "function underlying() view returns (address)",
  "function underlyingBalanceInVault() view returns (uint256)",
  "function underlyingBalanceWithInvestment() view returns (uint256)",
  "function getPricePerFullShare() view returns (uint256)",
  "function vaultFractionToInvestNumerator() view returns (uint256)",
  "function vaultFractionToInvestDenominator() view returns (uint256)",
  "function setVaultFractionToInvest(uint256 numerator, uint256 denominator)",
];
const STRATEGY_ABI = [
  "function investedUnderlyingBalance() view returns (uint256)",
  "function withdrawAllToVault()",
  "function emergencyExit()",
];
const ERC20_ABI = [
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];
const ERRORS = new Interface([
  "error Error(string)",
  "error Panic(uint256)",
  "error ActionPaused(address market, uint8 action)",
]);

function revertReason(e) {
  const data = e.data || (e.info && e.info.error && e.info.error.data) || (e.error && e.error.data);
  if (typeof data === "string" && data.length >= 10) {
    try {
      const parsed = ERRORS.parseError(data);
      return `${parsed.name}(${parsed.args.map(String).join(", ")})`;
    } catch (_) {
      return `custom error ${data.slice(0, 10)}`;
    }
  }
  return (e.shortMessage || e.message || "revert").slice(0, 200);
}

// read that tolerates a reverting getter (some strategies cannot even report their balance)
const read = (promise) => promise.catch(() => null);

async function main() {
  const provider = hre.zksyncEthers.provider;
  const governance = addresses.Governance;
  const execute = !!process.env.EXECUTE;
  const stopInvesting = !process.env.KEEP_INVESTING;
  const only = process.env.ONLY ? process.env.ONLY.split(",").map((s) => s.trim()) : null;
  const isLocalFork = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(hre.network.config.url || "");

  let wallet;
  if (execute && !isLocalFork) {
    wallet = await hre.zksyncEthers.getWallet();
    if (wallet.address.toLowerCase() !== governance.toLowerCase()) {
      throw new Error(`The configured account ${wallet.address} is not governance (${governance})`);
    }
  }
  console.log(`Network: ${hre.network.name}. ${execute ? (isLocalFork ? "EXECUTING on the local fork as impersonated governance" : "EXECUTING as governance") : "Dry run, nothing is sent"}.`);

  // simulates the call from governance, then sends it when EXECUTE is set
  async function run(contract, method, args = []) {
    try {
      await provider.call({ from: governance, to: contract.target, data: contract.interface.encodeFunctionData(method, args) });
    } catch (e) {
      console.log(`    ${method}: WOULD REVERT, ${revertReason(e)}`);
      return false;
    }
    if (!execute) {
      console.log(`    ${method}: ok (simulated)`);
      return true;
    }
    if (isLocalFork) {
      await sendAs(governance, contract, method, args);
    } else {
      const tx = await contract.connect(wallet)[method](...args);
      await tx.wait();
      console.log(`    ${method}: sent ${tx.hash}`);
      return true;
    }
    console.log(`    ${method}: done`);
    return true;
  }

  for (const entry of VAULTS) {
    if (only && !only.includes(entry.id)) continue;
    const vault = new Contract(entry.vault, VAULT_ABI, provider);
    const strategy = new Contract(await vault.strategy(), STRATEGY_ABI, provider);
    const underlying = new Contract(await vault.underlying(), ERC20_ABI, provider);
    const [decimals, symbol] = [await underlying.decimals(), await underlying.symbol()];
    const fmt = (v) => (v === null ? "unreadable" : `${formatUnits(v, decimals)} ${symbol}`);
    const state = async (label) => {
      const cash = await read(vault.underlyingBalanceInVault());
      const total = await read(vault.underlyingBalanceWithInvestment());
      const invested = await read(strategy.investedUnderlyingBalance());
      console.log(`    ${label}: vault cash ${fmt(cash)}, in strategy ${fmt(invested)}, total ${fmt(total)}`);
      return invested;
    };

    console.log(`\n${entry.id}  vault ${entry.vault}  strategy ${strategy.target}`);
    await state("before");
    const freed = await run(strategy, entry.exit);
    if (freed && stopInvesting) {
      const numerator = await vault.vaultFractionToInvestNumerator();
      if (numerator !== 0n) {
        await run(vault, "setVaultFractionToInvest", [0, await vault.vaultFractionToInvestDenominator()]);
      }
    }
    if (execute) {
      const left = await state("after ");
      if (left !== 0n) {
        console.log(`    WARNING: ${fmt(left)} is still in the strategy, holders cannot withdraw that part from the vault`);
      }
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
