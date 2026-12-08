// Regression tests: holders of a Venus vault must be able to exit whatever Venus does to the pool.
//
// Each case puts a strategy into a state that makes the implementation deployed at the fork block
// revert, then shows the current code getting everyone out:
//   - governance used emergencyExit before withdrawAllToVault
//   - Venus unlisted another market of the pool (the reward claim used to walk all markets)
//   - the market holds less cash than our position
//   - the reward pre-pay contract is switched off while ZK sits idle in the ZK strategy
//   - 6-decimals market, strategy deployed before the RewardPrePay contract existed (USDT)
//   - a reward token balance too small to sell (USDC.e)
//   - the market's borrow cap is used up while the strategy wants to lever (ETH)
//
// Runs against a mainnet fork, governance and the holders are impersonated (no private key):
//   npx hardhat fork --block 73300715
//   npx hardhat test test/venus/exit-hardening.js --network local

const { expect } = require("chai");
const { Contract, Interface, AbiCoder, keccak256, ZeroAddress } = require("ethers");
const hre = require("hardhat");
const addresses = require("../test-config.js");
const { assertLocalFork, sendAs, revertData, snapshot, revertTo, isolated, setStorage, upgradeStrategy } = require("../utilities/fork-utils.js");

const GOVERNANCE = addresses.Governance;
const COMPTROLLER = "0xddE4D098D9995B659724ae6d5E3FB9681Ac941B1";

const ZK_VAULT = "0xC0f64503dd4bF86b44b61b2Cb5fbD66D0f8832De";
const VZK = "0x697a70779C1A03Ba2BD28b7627a902BFf831b616";
// every holder of the ZK vault at block 73300715
const ZK_HOLDERS = [
  "0x6ead98ac60771343a361cf7558e8493b32fc8304",
  "0x7a07ff9b0b0b4185dbd52d79c351fe78cdca6adf",
  "0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2",
  "0xa144a344ee359e92efc05cafd58d534b1c5125de",
];
// governance is the only holder of the USDT vault
const USDT_VAULT = "0x8781202732b3B0ecC7A38fbAbfa55f8149dA1782";
// every holder of the USDC.e vault at block 73300715
const USDCE_VAULT = "0x6047987B668804506133887DB55eEb0A709C73c4";
const USDCE_HOLDERS = [
  "0xeb51ffe7b3c0078991ff9b95b4e409dcbaea42c4",
  "0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2",
];
// ZK is a reward token of every Venus strategy
const ZK_TOKEN = "0x5A7d6b2F92C77FAD6CCaBd7EE0624E64907Eaf3E";

// Venus storage layout at the fork block (isolated pools): Comptroller.markets is the mapping at
// slot 205 (isListed is the first field of the struct) and borrowCaps the one at slot 207,
// VToken.badDebt is slot 214 and VToken.internalCash slot 222. Each test checks through a getter
// that its write landed.
const COMPTROLLER_MARKETS_SLOT = 205n;
const COMPTROLLER_BORROW_CAPS_SLOT = 207n;
// RewardsDistributor.rewardTokenAccrued, the XVS a holder can claim
const DISTRIBUTOR_ACCRUED_SLOT = 253n;
const VTOKEN_BAD_DEBT_SLOT = "0xd6";
const VTOKEN_CASH_SLOT = "0xde";

const ERRORS = new Interface([
  "error Error(string)",
  "error Panic(uint256)",
  "error RedeemTransferOutNotPossible()",
  "error BorrowCapExceeded(address market, uint256 cap)",
]);
const mappingSlot = (key, slot) => keccak256(AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [key, slot]));
const PANIC_UNDERFLOW = ERRORS.encodeErrorResult("Panic", [0x11]);
const NO_CASH = ERRORS.encodeErrorResult("RedeemTransferOutNotPossible", []);
// How Venus refuses a redemption it has no cash for. Once interest has pushed its reserves above
// its cash, the check itself underflows before it can raise RedeemTransferOutNotPossible.
const CANNOT_PAY = [NO_CASH, PANIC_UNDERFLOW];
const reverted = (reason) => ERRORS.encodeErrorResult("Error", [reason]);

const VAULT_ABI = [
  "function strategy() view returns (address)",
  "function underlying() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function getPricePerFullShare() view returns (uint256)",
  "function underlyingBalanceInVault() view returns (uint256)",
  "function underlyingBalanceWithInvestment() view returns (uint256)",
  "function withdraw(uint256)",
  "function transfer(address,uint256) returns (bool)",
];
const VTOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function balanceOfUnderlying(address) returns (uint256)",
  "function getCash() view returns (uint256)",
  "function totalReserves() view returns (uint256)",
  "function badDebt() view returns (uint256)",
  "function exchangeRateStored() view returns (uint256)",
  "function accrueInterest() returns (uint256)",
  "function totalBorrows() view returns (uint256)",
  "function borrowBalanceStored(address) view returns (uint256)",
];

// chai 4 cannot compare BigInts with gte/lt
const expectGte = (a, b, msg = "") => expect(a >= b, `${msg} expected ${a} >= ${b}`).to.equal(true);
const expectLt = (a, b, msg = "") => expect(a < b, `${msg} expected ${a} < ${b}`).to.equal(true);

describe("ZKSync Mainnet Venus: exits keep working when Venus degrades a pool", function () {
  let provider, controller, comptroller, base;

  // withdraws `shares` from `vault` and returns the underlying the holder received
  async function withdraw(vault, token, holder, shares) {
    const before = await token.balanceOf(holder);
    await sendAs(holder, vault, "withdraw", [shares]);
    return (await token.balanceOf(holder)) - before;
  }

  // every holder leaves; each must get at least what the shares were worth at `price`
  async function everyoneExits(vault, token, holders, price) {
    for (const holder of holders) {
      const shares = await vault.balanceOf(holder);
      const received = await withdraw(vault, token, holder, shares);
      expectGte(received, (shares * price) / (await unit(vault)), `payout to ${holder}`);
    }
    expect(await vault.totalSupply()).to.equal(0n);
  }

  // one full share, in share-wei (vault shares have the underlying's decimals)
  const unit = async (vault) => {
    const token = new Contract(await vault.underlying(), ["function decimals() view returns (uint8)"], provider);
    return 10n ** (await token.decimals());
  };

  // Runs `scenario` on the implementation deployed at the fork block, then again after upgrading the
  // strategy returned by `current()` to this repository's `artifact`. `scenario(fixed)` gets false
  // for the deployed implementation and true for the upgraded one.
  const onBothImplementations = (artifact, current, scenario) => isolated(async function () {
    const id = await snapshot();
    await scenario(false);
    await revertTo(id);
    await upgradeStrategy(current().target, artifact, GOVERNANCE);
    await scenario(true);
  });

  before(async function () {
    await assertLocalFork();
    provider = hre.zksyncEthers.provider;
    base = await snapshot();
    controller = new Contract(addresses.Controller, ["function doHardWork(address)"], provider);
    comptroller = new Contract(COMPTROLLER, [
      "function getAllMarkets() view returns (address[])",
      "function isMarketListed(address) view returns (bool)",
      "function getRewardDistributors() view returns (address[])",
      "function borrowCaps(address) view returns (uint256)",
    ], provider);
  });

  after(async function () {
    await revertTo(base);
  });

  describe("ZK vault", function () {
    let vault, strategy, zk, vZk;

    const onBoth = (scenario) => onBothImplementations("VenusFoldStrategyMainnet_ZK", () => strategy, scenario);

    before(async function () {
      vault = new Contract(ZK_VAULT, VAULT_ABI, provider);
      strategy = await hre.zksyncEthers.getContractAt("VenusFoldStrategyMainnet_ZK", await vault.strategy());
      zk = new Contract(await vault.underlying(), ["function balanceOf(address) view returns (uint256)"], provider);
      vZk = new Contract(VZK, VTOKEN_ABI, provider);
    });

    it("withdrawAllToVault and the last holder's exit work after an emergencyExit", onBoth(async function (fixed) {
      const price = await vault.getPricePerFullShare();
      // emergencyExit keeps the pending fee supplied, but Venus rounds the redemption up, so
      // slightly less than the fee is left; the fee collection then asked Venus for too much
      await sendAs(GOVERNANCE, strategy, "emergencyExit");
      expectLt(await vZk.balanceOfUnderlying.staticCall(strategy.target), await strategy.pendingFee(), "left supplied vs pending fee");

      if (!fixed) {
        expect(await revertData(GOVERNANCE, strategy, "withdrawAllToVault")).to.equal(PANIC_UNDERFLOW);
        return;
      }
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      expect(await strategy.pendingFee()).to.equal(0n);
      expectGte(await vault.getPricePerFullShare(), price);
      await everyoneExits(vault, zk, ZK_HOLDERS, price);
    }));

    it("unlisting another market of the pool does not block hard work or exits", onBoth(async function (fixed) {
      const price = await vault.getPricePerFullShare();
      const other = (await comptroller.getAllMarkets()).find((m) => m.toLowerCase() !== VZK.toLowerCase());
      expect(await comptroller.isMarketListed(other)).to.equal(true);
      await setStorage(COMPTROLLER, mappingSlot(other, COMPTROLLER_MARKETS_SLOT), 0);
      expect(await comptroller.isMarketListed(other), "the storage write must unlist the market").to.equal(false);
      // Venus pays no XVS at the fork block, so give the strategy something to claim
      const [distributorAddress] = await comptroller.getRewardDistributors();
      const distributor = new Contract(distributorAddress, ["function rewardTokenAccrued(address) view returns (uint256)"], provider);
      await setStorage(distributorAddress, mappingSlot(strategy.target, DISTRIBUTOR_ACCRUED_SLOT), 10n ** 18n);
      expect(await distributor.rewardTokenAccrued(strategy.target), "the storage write must set the accrued XVS").to.equal(10n ** 18n);

      if (!fixed) {
        // claimRewardToken(holder) walks every market of the pool
        expect(await revertData(GOVERNANCE, strategy, "withdrawAllToVault")).to.equal(reverted("market must be listed"));
        return;
      }
      await sendAs(GOVERNANCE, controller, "doHardWork", [ZK_VAULT]);
      // the claim for our own market went through and was paid out
      expect(await distributor.rewardTokenAccrued(strategy.target)).to.equal(0n);
      expectGte(await vault.getPricePerFullShare(), price);
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      await everyoneExits(vault, zk, ZK_HOLDERS, price);
    }));

    // Leaves the vZK market with half of our position in cash. Booking the difference as bad debt
    // keeps the exchange rate where it was. Returns our position and a function that puts the
    // cash back.
    async function drainMarket() {
      await sendAs(GOVERNANCE, vZk, "accrueInterest");
      const position = await vZk.balanceOfUnderlying.staticCall(strategy.target);
      const [cash, badDebt, rate] = [await vZk.getCash(), await vZk.badDebt(), await vZk.exchangeRateStored()];
      const newCash = (await vZk.totalReserves()) + position / 2n;
      await setStorage(VZK, VTOKEN_CASH_SLOT, newCash);
      await setStorage(VZK, VTOKEN_BAD_DEBT_SLOT, badDebt + cash - newCash);
      expect(await vZk.getCash(), "the storage write must set the cash").to.equal(newCash);
      expect(await vZk.exchangeRateStored(), "the exchange rate must not move").to.equal(rate);
      const refill = async () => {
        await setStorage(VZK, VTOKEN_CASH_SLOT, cash);
        await setStorage(VZK, VTOKEN_BAD_DEBT_SLOT, badDebt);
        expect(await vZk.exchangeRateStored(), "the exchange rate must not move").to.equal(rate);
      };
      return { position, refill };
    }

    it("the last holder keeps their shares while the market cannot pay them in full", onBoth(async function () {
      const price = await vault.getPricePerFullShare();
      // one account ends up with every share, so its withdrawal takes the vault's whole-supply path
      const [last, ...others] = ZK_HOLDERS;
      for (const holder of others) {
        await sendAs(holder, vault, "transfer", [last, await vault.balanceOf(holder)]);
      }
      const shares = await vault.balanceOf(last);
      expect(await vault.totalSupply()).to.equal(shares);

      const { refill } = await drainMarket();
      // paying out what the market has and burning every share would give away the rest
      expect(CANNOT_PAY).to.include(await revertData(last, vault, "withdraw", [shares]));

      await refill();
      expectGte(await withdraw(vault, zk, last, shares), (shares * price) / (await unit(vault)), "payout");
      expect(await vault.totalSupply()).to.equal(0n);
    }));

    it("a market short of cash: withdrawAllToVault stays all or nothing, emergencyExit takes what is there", onBoth(async function (fixed) {
      const price = await vault.getPricePerFullShare();
      const { position } = await drainMarket();

      // The vault burns the last holder's shares before it calls withdrawAllToVault and pays out
      // whatever arrives. A partial exit there would shortchange them, so it has to revert.
      expect(await revertData(GOVERNANCE, strategy, "withdrawAllToVault")).to.equal(NO_CASH);
      if (!fixed) {
        expect(await revertData(GOVERNANCE, strategy, "emergencyExit")).to.equal(NO_CASH);
        return;
      }

      await sendAs(GOVERNANCE, strategy, "emergencyExit");
      // about half came out and waits in the strategy, the rest is still supplied and still counted
      const idle = await zk.balanceOf(strategy.target);
      expectGte(idle, (position * 49n) / 100n, "idle in the strategy");
      expectLt(idle, (position * 51n) / 100n, "idle in the strategy");
      expectGte(await vault.underlyingBalanceWithInvestment(), (position * 99n) / 100n, "vault total");
      // holders are paid in full from the idle balance while it lasts ...
      const small = ZK_HOLDERS[3];
      const shares = await vault.balanceOf(small);
      expectGte(await withdraw(vault, zk, small, shares), (shares * price) / (await unit(vault)), "payout");
      // ... and nobody gets shares burned for more than the market can pay
      const big = ZK_HOLDERS[0];
      expect(CANNOT_PAY).to.include(await revertData(big, vault, "withdraw", [await vault.balanceOf(big)]));
      expect(CANNOT_PAY).to.include(await revertData(GOVERNANCE, strategy, "withdrawAllToVault"));
    }));

    it("never sells the holders' ZK as a reward when the pre-pay contract is switched off", isolated(async function () {
      await upgradeStrategy(strategy.target, "VenusFoldStrategyMainnet_ZK", GOVERNANCE);
      const price = await vault.getPricePerFullShare();
      // ZK is both the underlying and a reward token here. After an emergencyExit the whole
      // position is idle in the strategy, within reach of the reward sale.
      await sendAs(GOVERNANCE, strategy, "emergencyExit");
      const idle = await zk.balanceOf(strategy.target);
      await sendAs(GOVERNANCE, strategy, "setRewardPrePay", [ZeroAddress]);

      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      // the performance fee comes out of the idle balance, never more than a tenth of it
      expectGte(await vault.underlyingBalanceInVault(), (idle * 9n) / 10n, "vault cash");
      await everyoneExits(vault, zk, ZK_HOLDERS, price);
    }));
  });

  describe("USDT vault (6 decimals, deployed before the RewardPrePay contract)", function () {
    let vault, strategy, usdt;

    before(async function () {
      vault = new Contract(USDT_VAULT, VAULT_ABI, provider);
      strategy = await hre.zksyncEthers.getContractAt("VenusFoldStrategyMainnet_USDT", await vault.strategy());
      usdt = new Contract(await vault.underlying(), ["function balanceOf(address) view returns (uint256)"], provider);
    });

    it("the deployed implementation cannot be exited in full: Venus rejects a 1-wei redemption", isolated(async function () {
      const shares = await vault.balanceOf(GOVERNANCE);
      expect(await vault.totalSupply(), "governance must be the only holder").to.equal(shares);
      expect(await revertData(GOVERNANCE, vault, "withdraw", [shares])).to.equal(reverted("redeemAmount is zero"));
      expect(await revertData(GOVERNANCE, strategy, "withdrawAllToVault")).to.equal(reverted("redeemAmount is zero"));
    }));

    describe("current code", function () {
      let preUpgrade;

      before(async function () {
        preUpgrade = await snapshot();
        await upgradeStrategy(strategy.target, "VenusFoldStrategyMainnet_USDT", GOVERNANCE);
      });

      after(async function () {
        await revertTo(preUpgrade);
      });

      it("works without a RewardPrePay address", isolated(async function () {
        expect(await strategy.rewardPrePay()).to.equal(ZeroAddress);
        const price = await vault.getPricePerFullShare();
        await sendAs(GOVERNANCE, controller, "doHardWork", [USDT_VAULT]);
        expectGte(await vault.getPricePerFullShare(), price);
      }));

      it("pays a 1-wei withdrawal", isolated(async function () {
        expectGte(await withdraw(vault, usdt, GOVERNANCE, 1n), 1n);
      }));

      it("withdrawAllToVault can be repeated and hard work invests again", isolated(async function () {
        await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
        const cash = await vault.underlyingBalanceInVault();
        await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
        expect(await vault.underlyingBalanceInVault()).to.equal(cash);

        await sendAs(GOVERNANCE, controller, "doHardWork", [USDT_VAULT]);
        expect(await vault.underlyingBalanceInVault()).to.equal(0n);
        // supplying rounds down by up to a wei
        expectGte(await vault.underlyingBalanceWithInvestment(), cash - 2n);
      }));

      it("lets the only holder exit in full", isolated(async function () {
        const price = await vault.getPricePerFullShare();
        await everyoneExits(vault, usdt, [GOVERNANCE], price);
      }));
    });
  });

  describe("ETH vault", function () {
    const ETH_VAULT = "0x78b52Aa66d2dC895c42Fe519A2A58C777a8e30cf";
    let vault, strategy, vWeth;

    before(async function () {
      vault = new Contract(ETH_VAULT, VAULT_ABI, provider);
      strategy = await hre.zksyncEthers.getContractAt("VenusFoldStrategyMainnet_ETH", await vault.strategy());
      vWeth = new Contract(await strategy.cToken(), VTOKEN_ABI, provider);
    });

    it("hard work does not revert when the market's borrow cap is used up", onBothImplementations("VenusFoldStrategyMainnet_ETH", () => strategy, async function (fixed) {
      // Venus counts written-off debt against the cap
      await sendAs(GOVERNANCE, vWeth, "accrueInterest");
      const used = (await vWeth.totalBorrows()) + (await vWeth.badDebt());
      await setStorage(COMPTROLLER, mappingSlot(vWeth.target, COMPTROLLER_BORROW_CAPS_SLOT), used);
      expect(await comptroller.borrowCaps(vWeth.target), "the storage write must set the cap").to.equal(used);
      // make the strategy want to borrow
      await sendAs(GOVERNANCE, strategy, "setBorrowTargetFactorNumerator", [700]);
      await sendAs(GOVERNANCE, strategy, "setFold", [true]);

      if (!fixed) {
        const data = await revertData(GOVERNANCE, controller, "doHardWork", [ETH_VAULT]);
        expect(ERRORS.parseError(data).name).to.equal("BorrowCapExceeded");
        return;
      }
      const price = await vault.getPricePerFullShare();
      await sendAs(GOVERNANCE, controller, "doHardWork", [ETH_VAULT]);
      expect(await vWeth.borrowBalanceStored(strategy.target)).to.equal(0n);
      await everyoneExits(vault, new Contract(await vault.underlying(), ["function balanceOf(address) view returns (uint256)"], provider), [GOVERNANCE], price);
    }));
  });

  describe("USDC.e vault", function () {
    let vault, strategy, usdce;

    before(async function () {
      vault = new Contract(USDCE_VAULT, VAULT_ABI, provider);
      strategy = await hre.zksyncEthers.getContractAt("VenusFoldStrategyMainnet_USDCe", await vault.strategy());
      usdce = new Contract(await vault.underlying(), ["function balanceOf(address) view returns (uint256)"], provider);
    });

    it("a reward balance too small to sell does not block hard work or exits", onBothImplementations("VenusFoldStrategyMainnet_USDCe", () => strategy, async function (fixed) {
      const price = await vault.getPricePerFullShare();
      // 1 wei of ZK sells for nothing, and the liquidator is asked for at least 1 wei back. The
      // reward pre-pay contract has paid out single weis before, and anyone can send one.
      const zkToken = new Contract(ZK_TOKEN, ["function transfer(address,uint256) returns (bool)"], provider);
      await sendAs(VZK, zkToken, "transfer", [strategy.target, 1n]); // the vZK market holds ZK

      if (!fixed) {
        expect(await revertData(GOVERNANCE, controller, "doHardWork", [USDCE_VAULT])).to.equal(reverted("INSUFFICIENT_OUTPUT_AMOUNT"));
        expect(await revertData(GOVERNANCE, strategy, "withdrawAllToVault")).to.equal(reverted("INSUFFICIENT_OUTPUT_AMOUNT"));
        return;
      }
      await sendAs(GOVERNANCE, controller, "doHardWork", [USDCE_VAULT]);
      await sendAs(GOVERNANCE, strategy, "withdrawAllToVault");
      await everyoneExits(vault, usdce, USDCE_HOLDERS, price);
    }));
  });
});
