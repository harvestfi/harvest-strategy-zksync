// SPDX-License-Identifier: Unlicense
pragma solidity 0.8.24;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/math/SafeMath.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "../../base/interface/universalLiquidator/IUniversalLiquidator.sol";
import "../../base/upgradability/BaseUpgradeableStrategy.sol";
import "../../base/interface/reactorFusion/CTokenInterface.sol";
import "../../base/interface/reactorFusion/IComptroller.sol";
import "../../base/interface/venus/IRewardsDistributor.sol";
import "../../base/interface/venus/IVenusComptroller.sol";
import "../../base/interface/venus/IVenusVToken.sol";
import "../../base/interface/IRewardPrePay.sol";

contract VenusFoldStrategy is BaseUpgradeableStrategy {

  using SafeMath for uint256;
  using SafeERC20 for IERC20;

  address public constant harvestMSIG = address(0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2);
  address public constant _rewardPrePay = address(0xbB17B5689DcC01A42d976255C20BD86fEe7f96Cf);

  // Venus comptroller action ids, see IVenusComptroller
  uint8 internal constant ACTION_MINT = 0;
  uint8 internal constant ACTION_BORROW = 2;

  // additional storage slots (on top of BaseUpgradeableStrategy ones) are defined here
  bytes32 internal constant _CTOKEN_SLOT = 0x316ad921d519813e6e41c0e056b79e4395192c2b101f8b61cf5b94999360d568;
  bytes32 internal constant _COMPTROLLER_SLOT = 0x21864471ca9d8b67bc7f58951fb160897ce623fdb405c56534d08a363a47e235;
  bytes32 internal constant _STORED_SUPPLIED_SLOT = 0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2;
  bytes32 internal constant _PENDING_FEE_SLOT = 0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97;
  bytes32 internal constant _COLLATERALFACTORNUMERATOR_SLOT = 0x129eccdfbcf3761d8e2f66393221fa8277b7623ad13ed7693a0025435931c64a;
  bytes32 internal constant _FACTORDENOMINATOR_SLOT = 0x4e92df66cc717205e8df80bec55fc1429f703d590a2d456b97b74f0008b4a3ee;
  bytes32 internal constant _BORROWTARGETFACTORNUMERATOR_SLOT = 0xa65533f4b41f3786d877c8fdd4ae6d27ada84e1d9c62ea3aca309e9aa03af1cd;
  bytes32 internal constant _FOLD_SLOT = 0x1841be4c16015a744c9fbf595f7c6b32d40278c16c1fc7cf2de88c6348de44ba;

  // this would be reset on each upgrade
  address[] public rewardTokens;

  constructor() BaseUpgradeableStrategy() {
    assert(_CTOKEN_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.cToken")) - 1));
    assert(_COMPTROLLER_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.comptroller")) - 1));
    assert(_STORED_SUPPLIED_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.storedSupplied")) - 1));
    assert(_PENDING_FEE_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.pendingFee")) - 1));
    assert(_COLLATERALFACTORNUMERATOR_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.collateralFactorNumerator")) - 1));
    assert(_FACTORDENOMINATOR_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.factorDenominator")) - 1));
    assert(_BORROWTARGETFACTORNUMERATOR_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.borrowTargetFactorNumerator")) - 1));
    assert(_FOLD_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.fold")) - 1));
  }

  function initializeBaseStrategy(
    address _storage,
    address _underlying,
    address _vault,
    address _cToken,
    address _comptroller,
    address _rewardToken,
    uint256 _borrowTargetFactorNumerator,
    uint256 _collateralFactorNumerator,
    uint256 _factorDenominator,
    bool _fold
  )
  public initializer {
    BaseUpgradeableStrategy.initialize(
      _storage,
      _underlying,
      _vault,
      _comptroller,
      _rewardToken,
      harvestMSIG,
      _rewardPrePay
    );

    require(CTokenInterface(_cToken).underlying() == _underlying, "Underlying mismatch");

    _setCToken(_cToken);
    _setComptroller(_comptroller);

    require(_collateralFactorNumerator < _factorDenominator, "Numerator should be smaller than denominator");
    require(_borrowTargetFactorNumerator < _collateralFactorNumerator, "Target should be lower than limit");
    _setFactorDenominator(_factorDenominator);
    setUint256(_COLLATERALFACTORNUMERATOR_SLOT, _collateralFactorNumerator);
    setUint256(_BORROWTARGETFACTORNUMERATOR_SLOT, _borrowTargetFactorNumerator);
    setBoolean(_FOLD_SLOT, _fold);

    address[] memory markets = new address[](1);
    markets[0] = _cToken;
    IComptroller(_comptroller).enterMarkets(markets);
  }

  function currentBalance() public returns (uint256) {
    address _cToken = cToken();
    // amount we supplied
    uint256 suppliedInUnderlying = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    // amount we borrowed
    uint256 borrowedInUnderlying = CTokenInterface(_cToken).borrowBalanceCurrent(address(this));
    return suppliedInUnderlying.sub(borrowedInUnderlying);
  }

  function storedBalance() public view returns (uint256) {
    return getUint256(_STORED_SUPPLIED_SLOT);
  }

  function _updateStoredBalance() internal {
    uint256 balance = currentBalance();
    setUint256(_STORED_SUPPLIED_SLOT, balance);
  }

  function totalFeeNumerator() public view returns (uint256) {
    return strategistFeeNumerator().add(platformFeeNumerator()).add(profitSharingNumerator());
  }

  function pendingFee() public view returns (uint256) {
    return getUint256(_PENDING_FEE_SLOT);
  }

  function _accrueFee() internal {
    uint256 fee;
    if (currentBalance() > storedBalance()) {
      uint256 balanceIncrease = currentBalance().sub(storedBalance());
      fee = balanceIncrease.mul(totalFeeNumerator()).div(feeDenominator());
    }
    setUint256(_PENDING_FEE_SLOT, pendingFee().add(fee));
    _updateStoredBalance();
  }

  function _handleFee() internal {
    _accrueFee();
    uint256 fee = pendingFee();
    if (fee > 100) {
      // Never ask Venus for more than it holds for us or can pay out: after an emergencyExit the
      // position left behind can be a hair below the pending fee (redemptions round up). Whatever
      // is missing is paid from the idle balance below, and the rest of the fee stays pending.
      uint256 supplied = CTokenInterface(cToken()).balanceOfUnderlying(address(this));
      _redeem(Math.min(fee, Math.min(supplied, _redeemableCash())));
      address _underlying = underlying();
      fee = Math.min(fee, IERC20(_underlying).balanceOf(address(this)));
      uint256 balanceIncrease = fee.mul(feeDenominator()).div(totalFeeNumerator());
      _notifyProfitInRewardToken(_underlying, balanceIncrease);
      setUint256(_PENDING_FEE_SLOT, pendingFee().sub(fee));
    }
  }
  
  function depositArbCheck() public pure returns (bool) {
    // there's no arb here.
    return true;
  }

  function unsalvagableTokens(address token) public view returns (bool) {
    return (token == rewardToken() || token == underlying() || token == cToken());
  }

  function _investAllUnderlying() internal onlyNotPausedInvesting {
    address _underlying = underlying();
    uint256 underlyingBalance = IERC20(_underlying).balanceOf(address(this));
    if (underlyingBalance > 0) {
      _supply(underlyingBalance);
    }
    if (fold()) {
      _depositNoFlash();
    }
  }

  function withdrawAllToVault() public restricted {
    address _underlying = underlying();
    _withdrawMaximum(true);
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    if (balance > 0) {
      IERC20(_underlying).safeTransfer(vault(), balance);
    }
    _updateStoredBalance();
  }

  function emergencyExit() external onlyGovernance {
    _withdrawMaximum(false);
    _setPausedInvesting(true);
    _updateStoredBalance();
  }

  function _withdrawMaximum(bool claim) internal {
    if (claim) {
      _handleFee();
      _claimReward();
      _liquidateReward(_claimPendingPrePay());
    } else {
      _accrueFee();
    }
    // only the emergency exit (claim == false) may leave part of the position behind
    _redeemMaximum(!claim);
  }

  function continueInvesting() public onlyGovernance {
    _setPausedInvesting(false);
  }

  function withdrawToVault(uint256 amountUnderlying) public restricted {
    _accrueFee();
    address _underlying = underlying();
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    if (amountUnderlying <= balance) {
      IERC20(_underlying).safeTransfer(vault(), amountUnderlying);
      return;
    }
    uint256 toRedeem = amountUnderlying.sub(balance);
    // get some of the underlying
    _redeemPartial(toRedeem);
    // transfer the amount requested (or the amount we have) back to vault()
    IERC20(_underlying).safeTransfer(vault(), amountUnderlying);
    // Venus rounds redemptions up to whole vTokens, so up to one vToken's worth of underlying
    // (about 1e10 wei for an 18-decimals asset) usually stays behind. It is NOT supplied back here:
    // a withdrawal must keep working when the market stops accepting deposits (paused or capped).
    // The dust is used by the next withdrawal or invested by the next doHardWork.
    _updateStoredBalance();
  }

  function _redeemPartial(uint256 amountUnderlying) internal {
    address _underlying = underlying();
    uint256 balanceBefore = IERC20(_underlying).balanceOf(address(this));
    _redeemNoFlash(
      amountUnderlying,
      fold()? borrowTargetFactorNumerator():0
    );
    uint256 balanceAfter = IERC20(_underlying).balanceOf(address(this));
    require(balanceAfter.sub(balanceBefore) >= amountUnderlying, "Unable to withdraw the entire amountUnderlying");
  }

  function doHardWork() public restricted {
    _handleFee();
    _claimReward();
    _liquidateReward(_claimPendingPrePay());
    _investAllUnderlying();
    _updateStoredBalance();
  }

  /**
  * Salvages a token.
  */
  function salvage(address recipient, address token, uint256 amount) public onlyGovernance {
    // To make sure that governance cannot come in and take away the coins
    require(!unsalvagableTokens(token), "token is defined as not salvagable");
    IERC20(token).safeTransfer(recipient, amount);
  }

  function _claimReward() internal {
    address[] memory rewardDistributors = IComptroller(comptroller()).getRewardDistributors();
    // Claim for our own market only: the one-argument claimRewardToken walks every market of the
    // pool and reverts as soon as Venus unlists any of them.
    address[] memory markets = new address[](1);
    markets[0] = cToken();
    for (uint256 i = 0; i < rewardDistributors.length; i++) {
      // rewards are a bonus, a failing distributor must never block a withdrawal or a hard work
      try IRewardsDistributor(rewardDistributors[i]).claimRewardToken(address(this), markets) {} catch {}
    }
  }

  /**
  * Claims the ZK that the RewardPrePay contract holds for this strategy, if any. Strategies that
  * were deployed before the pre-pay existed have no address set.
  */
  function _claimPendingPrePay() internal returns (uint256) {
    address prePay = rewardPrePay();
    if (prePay == address(0) || IRewardPrePay(prePay).claimable(address(this)) == 0) {
      return 0;
    }
    return _claimPrePay();
  }

  function addRewardToken(address _token) public onlyGovernance {
    rewardTokens.push(_token);
  }

  function _liquidateReward(uint256 prePayAmount) internal {
    if (!sell()) {
      // Profits can be disabled for possible simplified and rapid exit
      emit ProfitsNotCollected(sell(), false);
      return;
    }
    address _rewardToken = rewardToken();
    address _universalLiquidator = universalLiquidator();
    address _underlying = underlying();
    address prePay = rewardPrePay();
    address prePayToken = prePay == address(0) ? address(0) : IRewardPrePay(prePay).ZK();
    for(uint256 i = 0; i < rewardTokens.length; i++){
      address token = rewardTokens[i];
      uint256 balance = IERC20(token).balanceOf(address(this));

      if (token == _underlying) {
        // The strategy's balance of the underlying is the holders' principal. Only what the
        // pre-pay contract just paid out in it is a reward.
        balance = token == prePayToken ? prePayAmount : 0;
      }

      if (balance > 0 && token != _rewardToken){
        IERC20(token).safeApprove(_universalLiquidator, 0);
        IERC20(token).safeApprove(_universalLiquidator, balance);
        // Best effort: reward dust that swaps to nothing (a single wei is enough) or a dead route
        // must not block a hard work or an exit. The tokens stay here for a later run.
        try IUniversalLiquidator(_universalLiquidator).swap(token, _rewardToken, balance, 1, address(this)) {} catch {
          IERC20(token).safeApprove(_universalLiquidator, 0);
        }
      }
    }

    uint256 rewardBalance = IERC20(_rewardToken).balanceOf(address(this));
    if (rewardBalance < 1e14) {
      return;
    }
    _notifyProfitInRewardToken(_rewardToken, rewardBalance);
    uint256 remainingRewardBalance = IERC20(_rewardToken).balanceOf(address(this));

    if (remainingRewardBalance == 0) {
      return;
    }

    if (_underlying != _rewardToken) {
      IERC20(_rewardToken).safeApprove(_universalLiquidator, 0);
      IERC20(_rewardToken).safeApprove(_universalLiquidator, remainingRewardBalance);
      IUniversalLiquidator(_universalLiquidator).swap(_rewardToken, _underlying, remainingRewardBalance, 1, address(this));
    }
  }

  /**
  * Returns the current balance.
  */
  function investedUnderlyingBalance() public view returns (uint256) {
    uint256 total = IERC20(underlying()).balanceOf(address(this)).add(storedBalance());
    uint256 fee = pendingFee();
    // the vault reads this on every deposit and withdrawal, so it must not underflow when a few
    // wei of pending fee outlive the position
    return total > fee ? total.sub(fee) : 0;
  }

  function _supply(uint256 amountUnderlying) internal {
    if (amountUnderlying == 0){
      return;
    }
    address _underlying = underlying();
    address _cToken = cToken();
    uint256 capacity = _mintCapacity();
    if (capacity == 0) {
      // the market does not take deposits right now, keep the funds idle in the strategy
      return;
    }
    if (amountUnderlying > capacity) {
      amountUnderlying = capacity;
    }
    IERC20(_underlying).safeApprove(_cToken, 0);
    IERC20(_underlying).safeApprove(_cToken, amountUnderlying);
    CTokenInterface(_cToken).mint(amountUnderlying);
  }

  /**
  * How much underlying the market accepts as new supply. Venus reverts mints while the action
  * is paused, and a supply cap of 0 means "no deposits" (only type(uint256).max is uncapped).
  */
  function _mintCapacity() internal returns (uint256) {
    address _cToken = cToken();
    address _comptroller = comptroller();
    if (IVenusComptroller(_comptroller).actionPaused(_cToken, ACTION_MINT)) {
      return 0;
    }
    uint256 supplyCap = IComptroller(_comptroller).supplyCaps(_cToken);
    if (supplyCap == type(uint256).max) {
      return type(uint256).max;
    }
    uint256 totalSupply = IERC20(_cToken).totalSupply().mul(CTokenInterface(_cToken).exchangeRateCurrent()).div(1e18);
    if (totalSupply.add(2) >= supplyCap) {
      return 0;
    }
    return supplyCap.sub(totalSupply).sub(2);
  }

  /**
  * How much more can be borrowed from the market, same pause and cap rules as _mintCapacity.
  */
  function _borrowCapacity() internal view returns (uint256) {
    address _cToken = cToken();
    address _comptroller = comptroller();
    if (IVenusComptroller(_comptroller).actionPaused(_cToken, ACTION_BORROW)) {
      return 0;
    }
    uint256 borrowCap = IComptroller(_comptroller).borrowCaps(_cToken);
    if (borrowCap == type(uint256).max) {
      return type(uint256).max;
    }
    // Venus counts the pool's bad debt against the cap as well
    uint256 totalBorrow = CTokenInterface(_cToken).totalBorrows().add(IVenusVToken(_cToken).badDebt());
    if (totalBorrow.add(2) >= borrowCap) {
      return 0;
    }
    return borrowCap.sub(totalBorrow).sub(2);
  }

  function _borrow(uint256 amountUnderlying) internal {
    if (amountUnderlying == 0){
      return;
    }
    CTokenInterface(cToken()).borrow(amountUnderlying);
  }

  function _redeem(uint256 amountUnderlying) internal {
    if (amountUnderlying == 0){
      return;
    }
    address _cToken = cToken();
    uint256 exchange = CTokenInterface(_cToken).exchangeRateCurrent();
    // redeemUnderlying converts the amount to vTokens rounding down and reverts with
    // "redeemAmount is zero" when those are worth nothing: any amount below one vToken on an
    // 18-decimals asset, a 1-wei amount on a 6-decimals one. Redeem the smallest number of vTokens
    // that pays out at least the amount instead (skipped if we do not hold that many).
    uint256 tokens = amountUnderlying.mul(1e18).div(exchange);
    if (tokens.mul(exchange).div(1e18) == 0) {
      tokens = tokens.add(1);
      if (tokens <= IERC20(_cToken).balanceOf(address(this))) {
        CTokenInterface(_cToken).redeem(tokens);
      }
      return;
    }
    CTokenInterface(_cToken).redeemUnderlying(amountUnderlying);
  }

  /**
  * What the market can pay out right now. Venus keeps its reserves out of redemptions and rounds
  * the vTokens it burns up, so a payout can exceed the request by up to one vToken's worth.
  * Call it after interest has been accrued in this transaction.
  */
  function _redeemableCash() internal view returns (uint256) {
    address _cToken = cToken();
    uint256 locked = CTokenInterface(_cToken).totalReserves()
      .add(IVenusVToken(_cToken).exchangeRateStored().div(1e18))
      .add(1);
    uint256 cash = CTokenInterface(_cToken).getCash();
    return cash > locked ? cash.sub(locked) : 0;
  }

  function _repay(uint256 amountUnderlying) internal {
    if (amountUnderlying == 0){
      return;
    }
    address _underlying = underlying();
    address _cToken = cToken();
    IERC20(_underlying).safeApprove(_cToken, 0);
    IERC20(_underlying).safeApprove(_cToken, amountUnderlying);
    CTokenInterface(_cToken).repayBorrow(amountUnderlying);
  }

  /**
  * Redeems the whole position except the pending fee.
  * allowPartial: when the market is short of cash, take what it can pay and leave the rest
  * supplied. Only emergencyExit does that. withdrawAllToVault must be all or nothing: the vault
  * calls it when the last holder burns the whole share supply (and from setStrategy) and treats
  * what arrives as everything, so there the redemption is not capped and Venus reverts it when
  * the market cannot pay in full.
  */
  function _redeemMaximum(bool allowPartial) internal {
    address _cToken = cToken();
    // amount we supplied (this also accrues interest, which the liquidity read below relies on)
    uint256 supplied = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    // amount we borrowed
    uint256 borrowed = CTokenInterface(_cToken).borrowBalanceCurrent(address(this));
    uint256 available = allowPartial ? _redeemableCash() : type(uint256).max;
    // the pending fee (plus one wei against rounding) stays supplied
    uint256 reserve = pendingFee().add(1);
    uint256 net = supplied.sub(borrowed);
    // nothing left above the reserve once the position is already withdrawn: this used to
    // underflow and made a second withdrawAllToVault (and with it vault.setStrategy) revert
    uint256 balance = net > reserve ? Math.min(net.sub(reserve), available) : 0;
    if (balance == 0 && borrowed == 0) {
      return;
    }

    _redeemNoFlash(balance, 0);
    if (allowPartial) {
      available = _redeemableCash();
    }
    supplied = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    if (Math.min(supplied, available) > reserve) {
      _redeem(Math.min(supplied, available).sub(reserve));
    }
  }

  function _depositNoFlash() internal {
    address _underlying = underlying();
    address _cToken = cToken();
    uint256 _denom = factorDenominator();
    uint256 _borrowNum = borrowTargetFactorNumerator();
    // amount we supplied
    uint256 supplied = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    // amount we borrowed
    uint256 borrowed = CTokenInterface(_cToken).borrowBalanceCurrent(address(this));
    uint256 balance = supplied.sub(borrowed);
    uint256 borrowTarget = balance.mul(_borrowNum).div(_denom.sub(_borrowNum));

    if (borrowed > borrowTarget) {
      _redeemPartial(0);
      borrowTarget = borrowed;
    } else {
      // every borrowed token is supplied back, so both sides of the market have to take it
      uint256 borrowAvail = Math.min(_borrowCapacity(), _mintCapacity());
      if (borrowAvail < borrowTarget.sub(borrowed)) {
        borrowTarget = borrowed.add(borrowAvail);
      }
    }

    while (borrowed < borrowTarget) {
      uint256 wantBorrow = borrowTarget.sub(borrowed);
      uint256 maxBorrow = supplied.mul(collateralFactorNumerator()).div(_denom).sub(borrowed);
      _borrow(Math.min(wantBorrow, maxBorrow));
      uint256 underlyingBalance = IERC20(_underlying).balanceOf(address(this));
      if (underlyingBalance > 0) {
        _supply(underlyingBalance);
      }
      //update parameters
      borrowed = CTokenInterface(_cToken).borrowBalanceCurrent(address(this));
      supplied = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    }
  }

  function _redeemNoFlash(uint256 amount, uint256 _borrowNum) internal {
    address _underlying = underlying();
    address _cToken = cToken();
    uint256 _denom = factorDenominator();
    // The strategy can hold idle underlying (redemption dust, or funds the market would not take).
    // `amount` is what has to be freed on top of that, so only the increase is counted below.
    uint256 balanceBefore = IERC20(_underlying).balanceOf(address(this));
    // amount we supplied
    uint256 supplied = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    // amount we borrowed
    uint256 borrowed = CTokenInterface(_cToken).borrowBalanceCurrent(address(this));
    uint256 newBorrowTarget;
    {
        uint256 oldBalance = supplied.sub(borrowed);
        uint256 newBalance = oldBalance.sub(amount);
        newBorrowTarget = newBalance.mul(_borrowNum).div(_denom.sub(_borrowNum));
    }
    while (borrowed > newBorrowTarget) {
      uint256 requiredCollateral = borrowed.mul(_denom).div(collateralFactorNumerator());
      uint256 toRepay = borrowed.sub(newBorrowTarget);
      // redeem just as much as needed to repay the loan
      // supplied - requiredCollateral = max redeemable, amount + repay = needed
      uint256 toRedeem = Math.min(supplied.sub(requiredCollateral), amount.add(toRepay));
      _redeem(toRedeem);
      // now we can repay our borrowed amount
      uint256 freed = IERC20(_underlying).balanceOf(address(this)).sub(balanceBefore);
      _repay(Math.min(toRepay, freed));
      // update the parameters
      borrowed = CTokenInterface(_cToken).borrowBalanceCurrent(address(this));
      supplied = CTokenInterface(_cToken).balanceOfUnderlying(address(this));
    }
    uint256 freedTotal = IERC20(_underlying).balanceOf(address(this)).sub(balanceBefore);
    if (freedTotal < amount) {
      uint256 toRedeem = amount.sub(freedTotal);
      uint256 balance = supplied.sub(borrowed);
      // redeem the most we can redeem
      _redeem(Math.min(toRedeem, balance));
    }
  }

  // updating collateral factor
  // note 1: one should settle the loan first before calling this
  // note 2: collateralFactorDenominator is 1000, therefore, for 20%, you need 200
  function _setCollateralFactorNumerator(uint256 _numerator) public onlyGovernance {
    require(_numerator <= factorDenominator(), "Collateral factor cannot be this high");
    require(_numerator > borrowTargetFactorNumerator(), "Collateral factor should be higher than borrow target");
    setUint256(_COLLATERALFACTORNUMERATOR_SLOT, _numerator);
  }

  function collateralFactorNumerator() public view returns (uint256) {
    return getUint256(_COLLATERALFACTORNUMERATOR_SLOT);
  }

  function _setFactorDenominator(uint256 _denominator) internal {
    setUint256(_FACTORDENOMINATOR_SLOT, _denominator);
  }

  function factorDenominator() public view returns (uint256) {
    return getUint256(_FACTORDENOMINATOR_SLOT);
  }

  function setBorrowTargetFactorNumerator(uint256 _numerator) public onlyGovernance {
    require(_numerator < collateralFactorNumerator(), "Target should be lower than collateral limit");
    setUint256(_BORROWTARGETFACTORNUMERATOR_SLOT, _numerator);
  }

  function borrowTargetFactorNumerator() public view returns (uint256) {
    return getUint256(_BORROWTARGETFACTORNUMERATOR_SLOT);
  }

  function setFold (bool _fold) public onlyGovernance {
    setBoolean(_FOLD_SLOT, _fold);
  }

  function fold() public view returns (bool) {
    return getBoolean(_FOLD_SLOT);
  }

  function _setCToken (address _target) internal {
    setAddress(_CTOKEN_SLOT, _target);
  }

  function cToken() public view returns (address) {
    return getAddress(_CTOKEN_SLOT);
  }

  function _setComptroller (address _target) internal {
    setAddress(_COMPTROLLER_SLOT, _target);
  }

  function comptroller() public view returns (address) {
    return getAddress(_COMPTROLLER_SLOT);
  }

  function finalizeUpgrade() external onlyGovernance {
    _finalizeUpgrade();
  }

  receive() external payable {}
}