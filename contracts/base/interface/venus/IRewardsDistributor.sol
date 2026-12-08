//SPDX-License-Identifier: Unlicense
pragma solidity 0.8.24;

interface IRewardsDistributor {
    // claims over every market of the pool, reverts when any of them has been unlisted
    function claimRewardToken(address holder) external;
    function claimRewardToken(address holder, address[] memory vTokens) external;
}
