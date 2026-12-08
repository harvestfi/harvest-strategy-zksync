# Factory Scripts

The scripts allow for a whitelisted party to deploy components of Harvest, such as vaults, pools, and strategies.
Important:
1. Set gas limit to VERY high (~9,000,000)
2. Deployments are pretty expensive: please make sure there is enough Ether (1 ETH, or more for one deployment).
3. Always simulate the transaction first on a fork: start one with `npx hardhat fork` and run the script with `--network local`
   (the built-in `hardhat` network is an empty zkSync node, not a fork, so mainnet contracts do not exist there)
4. Once simulation is successful, use the mainnet flag: `--network mainnet`
5. Take prerequisites into account (such as, creating a position token for Uniswap V3)

Latest factory addresses are located in `./test/test-config.js`, under `Factory`.

### Regular vault (with upgradable strategy)

Deploying a new vault with the standard reward PotPool, using an upgradable strategy implementation (that was deployed earlier):

```
npx hardhat run ./scripts/01-deploy-vault-regular-with-upgradable-strategy.js --network local
Regular vault deployment with upgradable strategy.
> Prerequisite: deploy upgradable strategy implementation
Specify a unique ID (for the JSON), vault's underlying token address, and upgradable strategy implementation address
prompt: id:  test_YEL_WETH
prompt: underlying:  0xc83cE8612164eF7A13d17DDea4271DD8e8EEbE5d
prompt: strategyImpl:  0xBa6b43ae8Ea74a5D7F4e65904aAf80bFB1Bc59CB
======
test_YEL_WETH: {
  "Underlying": "0xc83cE8612164eF7A13d17DDea4271DD8e8EEbE5d",
  "NewVault": "0xd1c9CE4C3D87B2B9dDc500F6f47E65FB7d426Ac2",
  "NewStrategy": "0x908B743A405F23Ea5877C14E32d76B1B7A97369D",
  "NewPool": "0x9b2C5A51adac687867C19Bd76656702b47A24e16"
}
======
Deployment complete. Add the JSON above to `harvest-api` (https://github.com/harvest-finance/harvest-api/blob/master/data/mainnet/addresses.json) repo and add entries to `tokens.js` and `pools.js`.
```

### Regular vault (no strategy)

Deploying a regular vault with the standard reward PotPool (no pre-defined strategy, but can be added later by Governance):

```
npx hardhat run ./scripts/02-deploy-vault-regular.js --network local
Regular vault deployment (no strategy).
Specify a unique ID (for the JSON) and the vault's underlying token address
prompt: id:  dai_test
prompt: underlying:  0x6B175474E89094C44Da98b954EedeAC495271d0F
======
dai_test: {
  "Underlying": "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  "NewVault": "0xd1c9CE4C3D87B2B9dDc500F6f47E65FB7d426Ac2",
  "NewStrategy": "0x0000000000000000000000000000000000000000",
  "NewPool": "0x9b2C5A51adac687867C19Bd76656702b47A24e16"
}
======
Deployment complete. Add the JSON above to `harvest-api` (https://github.com/harvest-finance/harvest-api/blob/master/data/mainnet/addresses.json) repo and add entries to `tokens.js` and `pools.js`.
```

### Winding a vault down

`17-retire-vaults.js` pulls everything out of a strategy into its vault (`withdrawAllToVault`) and sets the vault's invest
fraction to 0, so holders withdraw from the vault's own balance and a later hard work does not send the funds back. Use it when
the protocol behind a strategy freezes or deprecates a market. The vaults are listed at the top of the script.

It is a dry run unless `EXECUTE=1` is set: each call is simulated from the governance address and the outcome is printed.

```
npx hardhat run ./scripts/17-retire-vaults.js --network mainnet              # dry run against mainnet state
EXECUTE=1 npx hardhat run ./scripts/17-retire-vaults.js --network local      # rehearse on a fork, governance is impersonated
EXECUTE=1 npx hardhat run ./scripts/17-retire-vaults.js --network mainnet    # send, the configured account must be governance
```

`ONLY=venus_ZK` restricts the run to some entries, `KEEP_INVESTING=1` leaves the invest fraction alone.
