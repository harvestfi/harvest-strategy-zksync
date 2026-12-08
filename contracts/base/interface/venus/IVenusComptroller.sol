//SPDX-License-Identifier: Unlicense
pragma solidity 0.8.24;

// Venus isolated-pools comptroller. Actions: 0 = MINT, 1 = REDEEM, 2 = BORROW, 3 = REPAY, ...
interface IVenusComptroller {
    function actionPaused(address market, uint8 action) external view returns (bool);
}
