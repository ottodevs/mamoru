// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {MamoruActionPolicyV5} from "../src/MamoruActionPolicyV5.sol";
import {IModuleRegistry, IOraclePool} from "./Deploy.s.sol";

/**
 * Deployment of MamoruActionPolicyV5 (otto/mamoru#410) on Base and Monad. Coordinator only, after Ot's decision; nothing
 * here runs by itself. The steps, checks and what to do after: specs/007-onchain-action-policy/results/v5-deploy-runbook.md.
 *
 *   forge script script/DeployV5.s.sol --rpc-url $BASE_RPC_URL --sender $DEPLOYER     # dry run, Base
 *   forge script script/DeployV5.s.sol --rpc-url $MONAD_RPC_URL --sender $DEPLOYER    # dry run, Monad
 *
 * As DeployV3.s.sol: `ModuleRegistry.deployModule` creates the policy with CREATE2 from the registry (same address on both
 * chains) with a deployer-prefixed salt, and writes its ERC-7484 ModuleRecord in the same transaction. The constructor
 * arguments are V3's, chain by chain (test/DeployV5.t.sol compares them), so what V5 can reach is what V3 can: the same
 * Uniswap deployment, the same vault list, the same bridge on Base and none on Monad. The arguments differ between the
 * chains, so the addresses do too.
 *
 * Pinned: `run()` deploys only from PINNED_DEPLOYER, with PINNED_GUARDIAN and PINNED_NONCE, and only when the init code
 * hash and the predicted address are this chain's pins (`expected`). A source or compiler change moves them:
 * test/DeployV5.t.sol fails then, and re-pinning is a deliberate edit, before any account embeds the address.
 */
contract DeployMamoruActionPolicyV5 is Script {
    address constant REGISTRY = 0x000000000069E2a187AEFFb852bF3cCdC95151B2;
    address constant SMART_SESSION = 0x00000000002B0eCfbD0496EE71e01257dA0E37DE;
    /// The resolver Mamoru's other session policies are registered under (TimeFramePolicy's record, both chains).
    address constant RESOLVER_REFERENCE = 0x8177451511dE0577b911C254E9551D981C26dc72;
    uint16 constant CARDINALITY_STEP = 500;
    /// Observations every pool must hold (V5 checks the ring held at each priced use): the long TWAP window, 1 a second.
    uint16 constant CARDINALITY_TARGET = 1_800;

    /// V3's deployer and guardian (DeployV3.s.sol). Salt nonces 1 to 5 are V1, MamoruGasPolicy, V2, V3 and the pause gate.
    address public constant PINNED_DEPLOYER = 0x8F7D5E4F206a91c58132b8f88c629b45d8dcb5A0;
    address public constant PINNED_GUARDIAN = 0xA8E6EF87e612fA5c54668Cc1fF0aC809e1321FdD;
    uint96 public constant PINNED_NONCE = 6;

    /// keccak256(init code) and the CREATE2 address for each chain, with the pinned deployer, guardian and nonce.
    function expected(uint256 chainId) public pure returns (bytes32 initCodeHash, address policy) {
        if (chainId == 8453) {
            return (
                0xfc21eb22d1ce946af6000617aa0fa01f52d160672482860bb340d0d1a7f44f7f,
                0xACDDA9C4d7273284166740357d734095a1FE8606
            );
        }
        if (chainId == 143) {
            return (
                0xd539941460afd652117646ce4eb56b24ca182066cf9468fa17e13cc1a7036c80,
                0x246DE01BDD589ba7ea199c00A870b6dd67218001
            );
        }
        revert("DeployV5: Base (8453) or Monad (143) only");
    }

    /// The gate `run()` applies: refuses any deployer, guardian, nonce or init code that does not give the pinned address.
    function checkPinned(uint256 chainId, address deployer, address guardian, uint96 nonce)
        public
        pure
        returns (address policy)
    {
        require(
            deployer == PINNED_DEPLOYER && guardian == PINNED_GUARDIAN && nonce == PINNED_NONCE, "DeployV5: not pinned"
        );
        bytes32 h = keccak256(initCode(guardian, argsFor(chainId)));
        (bytes32 wantHash, address want) = expected(chainId);
        require(h == wantHash, "DeployV5: init code hash moved (rebuild or source change): re-pin deliberately");
        policy = predict(deployer, nonce, h);
        require(policy == want, "DeployV5: predicted address is not the pinned one");
    }

    function predict(address deployer, uint96 nonce, bytes32 initCodeHash) public pure returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), REGISTRY, saltFor(deployer, nonce), initCodeHash))))
        );
    }

    struct Args {
        address npm;
        address router;
        address factory;
        address[] vaults;
        address tokenMessenger;
        address burnToken;
        uint32 destinationDomain;
        address[] pools;
    }

    /// packages/registry/{base,monad}.json, as DeployV3.s.sol `argsFor`.
    function argsFor(uint256 chainId) public pure returns (Args memory a) {
        if (chainId == 8453) {
            a.npm = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
            a.router = 0x2626664c2603336E57B271c5C0b26F421741e481;
            a.factory = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
            a.vaults = new address[](2);
            a.vaults[0] = 0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61; // gtUSDCp (Gauntlet USDC Prime, MetaMorpho)
            a.vaults[1] = 0xC768c589647798a6EE01A91FdE98EF2ed046DBD6; // waBasUSDC (Aave v3 static aToken v2)
            a.tokenMessenger = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
            a.burnToken = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
            a.destinationDomain = 15;
            a.pools = new address[](3);
            a.pools[0] = 0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1; // USDC/USDT 0.01%
            a.pools[1] = 0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef; // USDC/cbBTC 0.05%
            a.pools[2] = 0x6c561B446416E1A00E8E93E221854d6eA4171372; // WETH/USDC 0.3%
        } else if (chainId == 143) {
            a.npm = 0x7197E214c0b767cFB76Fb734ab638E2c192F4E53;
            a.router = 0xfE31F71C1b106EAc32F1A19239c9a9A72ddfb900;
            a.factory = 0x204FAca1764B154221e35c0d20aBb3c525710498;
            a.vaults = new address[](0);
            a.pools = new address[](1);
            a.pools[0] = 0x659bD0BC4167BA25c62E05656F78043E7eD4a9da; // WMON/USDC 0.3%
        } else {
            revert("DeployV5: Base (8453) or Monad (143) only");
        }
    }

    function run() external returns (address policy) {
        address want = checkPinned(block.chainid, msg.sender, PINNED_GUARDIAN, PINNED_NONCE);
        policy = deploy(msg.sender, PINNED_NONCE, PINNED_GUARDIAN, argsFor(block.chainid));
        require(policy == want, "DeployV5: deployed address is not the pinned one");
    }

    function saltFor(address deployer, uint96 nonce) public pure returns (bytes32) {
        return bytes32(abi.encodePacked(deployer, nonce));
    }

    function initCode(address guardian, Args memory a) public pure returns (bytes memory) {
        return abi.encodePacked(
            type(MamoruActionPolicyV5).creationCode,
            abi.encode(
                SMART_SESSION,
                a.npm,
                a.router,
                a.factory,
                guardian,
                a.vaults,
                a.tokenMessenger,
                a.burnToken,
                a.destinationDomain
            )
        );
    }

    function deploy(address deployer, uint96 nonce, address guardian, Args memory a) public returns (address policy) {
        IModuleRegistry r = IModuleRegistry(REGISTRY);
        bytes32 resolverUID = r.findModule(RESOLVER_REFERENCE).resolverUID;
        vm.startBroadcast(deployer);
        policy = r.deployModule(saltFor(deployer, nonce), resolverUID, initCode(guardian, a), "", "");
        for (uint256 i; i < a.pools.length; i++) {
            raiseCardinality(a.pools[i]);
        }
        vm.stopBroadcast();
        IModuleRegistry.ModuleRecord memory rec = r.findModule(policy);
        require(rec.resolverUID == resolverUID, "ModuleRecord: unexpected resolver");
        require(rec.sender == deployer, "ModuleRecord: registered by someone else");
        MamoruActionPolicyV5 p = MamoruActionPolicyV5(policy);
        require(p.SMART_SESSION() == SMART_SESSION && p.GUARDIAN() == guardian, "SMART_SESSION, GUARDIAN");
        require(
            address(p.NPM()) == a.npm && p.ROUTER() == a.router && address(p.FACTORY()) == a.factory, "Uniswap contracts"
        );
        require(address(p.DEPTH()).code.length != 0 && p.DEPTH().IMPACT_DIVISOR() == 10, "DEPTH");
        require(
            p.ROUTES().TOKEN_MESSENGER() == a.tokenMessenger && p.ROUTES().BURN_TOKEN() == a.burnToken
                && p.ROUTES().DESTINATION_DOMAIN() == a.destinationDomain,
            "bridge"
        );
        for (uint256 i; i < a.vaults.length; i++) {
            require(p.ROUTES().vaultAsset(a.vaults[i]) != address(0), "vault list");
        }
        console2.log("MamoruActionPolicyV5:", policy);
        console2.log("MamoruV5Depth:", address(p.DEPTH()));
        console2.log("MamoruV3Routes:", address(p.ROUTES()));
    }

    function raiseCardinality(address pool) public {
        (,,,, uint16 next,,) = IOraclePool(pool).slot0();
        while (next < CARDINALITY_TARGET) {
            uint16 n = CARDINALITY_TARGET - next > CARDINALITY_STEP ? next + CARDINALITY_STEP : CARDINALITY_TARGET;
            IOraclePool(pool).increaseObservationCardinalityNext(n);
            next = n;
        }
    }
}
