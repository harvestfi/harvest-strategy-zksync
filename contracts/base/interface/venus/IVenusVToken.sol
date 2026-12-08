//SPDX-License-Identifier: Unlicense
pragma solidity 0.8.24;

// Venus isolated-pools vToken views that the Compound-style CTokenInterface does not have.
interface IVenusVToken {
    function exchangeRateStored() external view returns (uint256);
    // debt written off by the pool; Venus counts it against the borrow cap
    function badDebt() external view returns (uint256);
}
