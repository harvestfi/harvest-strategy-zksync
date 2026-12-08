// Regression test: withdrawing from the Venus ZK vault while Venus has MINT paused on vZK_Core.
//
// Venus rounds redeemUnderlying() up, so a partial withdrawal leaves some dust in the strategy.
// The old withdrawToVault() supplied that dust back with mint(), which Venus rejects with
// ActionPaused(vZK, MINT) once the market is frozen, so no holder could withdraw.
//
// Runs against a mainnet fork pinned where the market is already paused. No private key is
// needed, governance and the holders are impersonated on the fork:
//   npx hardhat fork --block 73300715
//   npx hardhat test test/venus/zk-mint-paused.js --network local

const { expect } = require("chai");
const { Contract, Interface } = require("ethers");
const hre = require("hardhat");
const addresses = require("../test-config.js");
const { assertLocalFork, sendAs, revertData, snapshot, revertTo, isolated, upgradeStrategy } = require("../utilities/fork-utils.js");

const VAULT = "0xC0f64503dd4bF86b44b61b2Cb5fbD66D0f8832De";
const ZK = "0x5A7d6b2F92C77FAD6CCaBd7EE0624E64907Eaf3E";
const VZK = "0x697a70779C1A03Ba2BD28b7627a902BFf831b616";
const COMPTROLLER = "0xddE4D098D9995B659724ae6d5E3FB9681Ac941B1";
const GOVERNANCE = addresses.Governance;

// every holder of the vault at block 73300715
const HOLDERS = [
  "0x6ead98ac60771343a361cf7558e8493b32fc8304",
  "0x7a07ff9b0b0b4185dbd52d79c351fe78cdca6adf",
  "0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2",
  "0xa144a344ee359e92efc05cafd58d534b1c5125de",
];

const MINT_PAUSED = new Interface(["error ActionPaused(address market, uint8 action)"])
  .encodeErrorResult("ActionPaused", [VZK, 0]);
const PANIC_UNDERFLOW = new Interface(["error Panic(uint256)"]).encodeErrorResult("Panic", [0x11]);

// redemption dust is bounded by one vToken unit, about 1e10 wei of ZK
const DUST = 10n ** 12n;

// chai 4 cannot compare BigInts with gte/lt
const expectGte = (a, b, msg = "") => expect(a >= b, `${msg} expected ${a} >= ${b}`).to.equal(true);
const expectLt = (a, b, msg = "") => expect(a < b, `${msg} expected ${a} < ${b}`).to.equal(true);

describe("ZKSync Mainnet Venus ZK: withdrawals while minting is paused", function () {
  let provider, vault, strategy, controller, zk, vZk, comptroller;

  const sharesOf = (holder) => vault.balanceOf(holder);

  // withdraws `shares` and returns the ZK the holder received
  async function withdraw(holder, shares) {
    const before = await zk.balanceOf(holder);
    await sendAs(holder, vault, "withdraw", [shares]);
    return (await zk.balanceOf(holder)) - before;
  }

  before(async function () {
    await assertLocalFork();
    provider = hre.zksyncEthers.provider;
    vault = new Contract(VAULT, [
      "function strategy() view returns (address)",
      "function totalSupply() view returns (uint256)",
      "function balanceOf(address) view returns (uint256)",
      "function getPricePerFullShare() view returns (uint256)",
      "function underlyingBalanceInVault() view returns (uint256)",
      "function underlyingBalanceWithInvestment() view returns (uint256)",
      "function withdraw(uint256)",
    ], provider);
    strategy = await hre.zksyncEthers.getContractAt("VenusFoldStrategyMainnet_ZK", await vault.strategy());
    controller = new Contract(addresses.Controller, ["function doHardWork(address)"], provider);
    zk = new Contract(ZK, ["function balanceOf(address) view returns (uint256)"], provider);
    vZk = new Contract(VZK, ["function balanceOf(address) view returns (uint256)"], provider);
    comptroller = new Contract(COMPTROLLER, ["function actionPaused(address,uint8) view returns (bool)"], provider);

    expect(await comptroller.actionPaused(VZK, 0), "fork must be at a block where vZK minting is paused").to.equal(true);
    expect(await comptroller.actionPaused(VZK, 1), "redeeming must still be open").to.equal(false);
  });

  describe("deployed implementation", function () {
    it("partial withdrawals and hard work revert with ActionPaused(vZK, MINT)", isolated(async function () {
      for (const holder of HOLDERS) {
        const shares = await sharesOf(holder);
        expect(await revertData(holder, vault, "withdraw", [shares / 2n]), `withdraw by ${holder}`).to.equal(MINT_PAUSED);
      }
      expect(await revertData(GOVERNANCE, controller, "doHardWork", [VAULT])).to.equal(MINT_PAUSED);
    }));

    it("governance can free the funds with withdrawAllToVault, without an upgrade", isolated(async function () {
      const priceBefore = await vault.getPricePerFullShare();
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");

      expect(await vault.underlyingBalanceInVault()).to.equal(await vault.underlyingBalanceWithInvestment());
      expectGte(await vault.getPricePerFullShare(), priceBefore);
      for (const holder of HOLDERS) {
        const shares = await sharesOf(holder);
        const received = await withdraw(holder, shares);
        expectGte(received, (shares * priceBefore) / 10n ** 18n, `payout to ${holder}`);
      }
      expect(await vault.totalSupply()).to.equal(0n);
    }));

    it("a second withdrawAllToVault underflows, which would also block vault.setStrategy", isolated(async function () {
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      expect(await revertData(GOVERNANCE, strategy, "withdrawAllToVault")).to.equal(PANIC_UNDERFLOW);
    }));
  });

  describe("fixed implementation", function () {
    let preUpgrade;

    before(async function () {
      preUpgrade = await snapshot();

      await upgradeStrategy(strategy.target, "VenusFoldStrategyMainnet_ZK", GOVERNANCE);
    });

    after(async function () {
      await revertTo(preUpgrade);
    });

    it("keeps the strategy's configuration across the upgrade", isolated(async function () {
      expect(await strategy.vault()).to.equal(VAULT);
      expect(await strategy.underlying()).to.equal(ZK);
      expect(await strategy.cToken()).to.equal(VZK);
      expect(await strategy.comptroller()).to.equal(COMPTROLLER);
      expect(await strategy["rewardTokens(uint256)"](1)).to.equal(ZK);
      expect(await strategy.nextImplementation()).to.equal("0x0000000000000000000000000000000000000000");
    }));

    it("pays partial withdrawals in full and never mints", isolated(async function () {
      const priceBefore = await vault.getPricePerFullShare();
      const vTokensBefore = await vZk.balanceOf(strategy.target);
      const [whale, second, , small] = HOLDERS;

      const half = (await sharesOf(second)) / 2n;
      expectGte(await withdraw(second, half), (half * priceBefore) / 10n ** 18n);

      // the first withdrawal left redemption dust in the strategy; the next ones start from it
      const tenth = (await sharesOf(whale)) / 10n;
      expectGte(await withdraw(whale, tenth), (tenth * priceBefore) / 10n ** 18n);
      const all = await sharesOf(small);
      expectGte(await withdraw(small, all), (all * priceBefore) / 10n ** 18n);

      expectLt(await zk.balanceOf(strategy.target), DUST, "idle dust");
      expectLt(await vZk.balanceOf(strategy.target), vTokensBefore, "vTokens only go down");
      expectGte(await vault.getPricePerFullShare(), priceBefore);
    }));

    it("hard work runs while the market is frozen and leaves withdrawals working", isolated(async function () {
      const priceBefore = await vault.getPricePerFullShare();
      const vTokensBefore = await vZk.balanceOf(strategy.target);

      await sendAs(GOVERNANCE, controller, "doHardWork", [VAULT]);

      expectGte(await vault.getPricePerFullShare(), priceBefore);
      expectGte(vTokensBefore, await vZk.balanceOf(strategy.target), "nothing can be supplied");
      const shares = await sharesOf(HOLDERS[1]);
      expectGte(await withdraw(HOLDERS[1], shares), (shares * priceBefore) / 10n ** 18n);
    }));

    it("withdrawAllToVault can be repeated", isolated(async function () {
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      const cash = await vault.underlyingBalanceInVault();
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      expectGte(await vault.underlyingBalanceInVault(), cash);
      expectGte(await vault.underlyingBalanceWithInvestment(), cash);
    }));

    it("lets every holder exit straight from the strategy", isolated(async function () {
      const priceBefore = await vault.getPricePerFullShare();
      for (const holder of HOLDERS) {
        const shares = await sharesOf(holder);
        const received = await withdraw(holder, shares);
        expectGte(received, (shares * priceBefore) / 10n ** 18n, `payout to ${holder}`);
      }
      expect(await vault.totalSupply()).to.equal(0n);
      expect(await vault.underlyingBalanceInVault()).to.equal(0n);
      expectLt(await zk.balanceOf(strategy.target), DUST, "idle dust");
    }));
  });
});
