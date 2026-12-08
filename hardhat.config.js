// require("@nomiclabs/hardhat-etherscan");
require("@nomiclabs/hardhat-web3");
require("@matterlabs/hardhat-zksync");
require('hardhat-contract-sizer');
require("@nomiclabs/hardhat-truffle5");

const fs = require("fs");
const path = require("path");
const { task, types } = require("hardhat/config");

// Node >= 24 ships undici 7 and installs it as the process-wide HTTP dispatcher. That dispatcher
// rejects the `maxRedirections` option the zksync plugins (undici 6) use to download zksolc and
// anvil-zksync, so first-time downloads die with "maxRedirections is not supported". Installing an
// undici 6 dispatcher keeps the downloads working on every Node version.
const { Agent, setGlobalDispatcher } = require("undici");
setGlobalDispatcher(new Agent());

// dev-keys.json is optional. Recognised keys:
//   alchemyKey (alchemyKeyMainnet is accepted as an alias), mnemonic, etherscanAPI
// Environment variables win over the file:
//   ALCHEMY_KEY, ZKSYNC_RPC_URL, ETH_RPC_URL, MNEMONIC, ETHERSCAN_API_KEY
const keysPath = path.join(__dirname, "dev-keys.json");
const secret = fs.existsSync(keysPath) ? require(keysPath) : {};

const alchemyKey = process.env.ALCHEMY_KEY || secret.alchemyKey || secret.alchemyKeyMainnet;
const zksyncRpc = process.env.ZKSYNC_RPC_URL
  || (alchemyKey ? `https://zksync-mainnet.g.alchemy.com/v2/${alchemyKey}` : "https://mainnet.era.zksync.io");
const ethRpc = process.env.ETH_RPC_URL
  || (alchemyKey ? `https://eth-mainnet.g.alchemy.com/v2/${alchemyKey}` : "mainnet");

// Without a mnemonic the local networks fall back to the well-known Hardhat test mnemonic,
// and `mainnet` has no account at all, so nothing can be broadcast by accident.
const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const mnemonic = process.env.MNEMONIC || secret.mnemonic;
const localAccounts = { mnemonic: mnemonic || TEST_MNEMONIC };
const mainnetAccounts = mnemonic ? { mnemonic } : [];

// LOCAL_NODE_PORT lets several forks run side by side (also the default for `npx hardhat fork`)
const LOCAL_NODE_PORT = Number(process.env.LOCAL_NODE_PORT || 8011);

// `hardhat test` on the built-in `hardhat` network starts an EMPTY in-memory node: the
// zksync plugin ignores `forking`. To test against mainnet state, start a fork with this
// task and point the tests at it with `--network local`.
//   npx hardhat fork                    (latest block)
//   npx hardhat fork --block 53801130   (pinned block)
async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) {
    throw new Error(`${method} failed: ${body.error.message}`);
  }
  return body.result;
}

task("fork", "Starts a local anvil-zksync node forked from zkSync Era mainnet (use with --network local)")
  .addOptionalParam("block", "Block number to fork at (default: latest)", undefined, types.int)
  .addOptionalParam("port", "Port to listen on", LOCAL_NODE_PORT, types.int)
  .addOptionalParam("protocol", "Protocol version of the forked block (default: read from the RPC)", undefined, types.int)
  .setAction(async ({ block, port, protocol }, hre) => {
    const forkBlock = block !== undefined ? block : Number(await rpc(zksyncRpc, "eth_blockNumber", []));
    // anvil-zksync executes with its own default protocol version unless told otherwise, and with
    // the wrong one every call on forked contracts silently returns empty data.
    if (protocol === undefined) {
      const details = await rpc(zksyncRpc, "zks_getBlockDetails", [forkBlock]);
      const match = /(\d+)/.exec((details && details.protocolVersion) || "");
      if (!match) {
        throw new Error(`Could not read the protocol version of block ${forkBlock}; pass --protocol <n>`);
      }
      protocol = Number(match[1]);
    }
    console.log(`Forking zkSync Era at block ${forkBlock} (protocol version ${protocol}) on port ${port}`);
    await hre.run("node-zksync", { fork: zksyncRpc, forkBlockNumber: forkBlock, port, protocolVersion: protocol });
  });

// You need to export an object to set up your config
// Go to https://hardhat.org/config/ to learn more

/**
 * @type import('hardhat/config').HardhatUserConfig
 */
module.exports = {
  defaultNetwork: "hardhat",
  networks: {
    hardhat: {
      accounts: localAccounts,
      chainId: 324,
      zksync: true,
      ethNetwork: ethRpc,
      forking: {
        url: zksyncRpc,
        // blockNumber: 32302450, // <-- edit here
      },
    },
    mainnet: {
      url: `https://mainnet.era.zksync.io`,
      zksync: true,
      ethNetwork: ethRpc,
      accounts: mainnetAccounts,
      verifyURL: 'https://zksync2-mainnet-explorer.zksync.io/contract_verification',
      enableVerifyURL: true,
    },
    local: {
      url: `http://127.0.0.1:${LOCAL_NODE_PORT}`,
      ethNetwork: "", // in-memory node doesn't support eth node; removing this line will cause an error
      zksync: true,
      accounts: localAccounts,
    }
  },
  solidity: {
    compilers: [
      {
        version: "0.8.24",
        settings: {
          optimizer: {
            enabled: true,
            runs: 1,
          },
        },
      },
    ],
  },
  zksolc: {
    version: "1.5.11",
    compilerSource: "binary",
    settings: {
      optimizer: {
        enabled: true,
        mode: 'z',
        fallback_to_optimizing_for_size: true,
      }
    },
  },
  // The plugin's default (0.6.x) cannot parse the protocol version mainnet runs today,
  // so forking fails with "unknown variant `Version33`". Bump this when mainnet upgrades again.
  zksyncAnvil: {
    version: "0.8.0",
  },
  mocha: {
    timeout: 2000000
  },
  contractSizer: {
    alphaSort: false,
    disambiguatePaths: false,
    runOnCompile: false,
    strict: false,
  },
  etherscan: {
    apiKey: process.env.ETHERSCAN_API_KEY || secret.etherscanAPI,
  },
};
