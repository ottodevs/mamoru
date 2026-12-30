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
 *   forge script script/DeployV5.s.sol --sig 'verify()' --rpc-url <chain>             # after it, on the live chain: read only
 *
 * As DeployV3.s.sol: `ModuleRegistry.deployModule` creates the policy with CREATE2 from the registry with a
 * deployer-prefixed salt, and writes its ERC-7484 ModuleRecord in the same transaction. The constructor arguments are
 * V3's, chain by chain (test/DeployV5.t.sol compares them), so what V5 can reach is what V3 can: the same Uniswap
 * deployment, the same vault list, the same bridge on Base and none on Monad. The arguments differ between the chains, so
 * the addresses do too.
 *
 * Pinned: `run()` deploys only from PINNED_DEPLOYER, with PINNED_GUARDIAN and PINNED_NONCE, and only when this chain's
 * init code hash, predicted address and surroundings are its pins (`expected`). The surroundings are what the init code
 * does not hold and the deployment depends on: the pools whose ring it raises, the resolver of the ModuleRecord, and each
 * vault with its asset. A source, compiler or list change moves them: test/DeployV5.t.sol fails then, and re-pinning is a
 * deliberate edit, before any account embeds the address.
 *
 * It can be run again: what is already there is checked and skipped (a run that stopped after the policy raises the
 * pools that are left). `run()` checks inside forge's simulation; `verify()` reads what the chain holds once the
 * transactions landed, and that each pool really holds the observations V5 needs. That is not so at once: a raised ring
 * grows only when the pool has written its last slot, which can take as many swaps as the ring had slots. Nothing is
 * switched on before `verify()` passes on the live chain.
 */
contract DeployMamoruActionPolicyV5 is Script {
    address constant REGISTRY = 0x000000000069E2a187AEFFb852bF3cCdC95151B2;
    address constant SMART_SESSION = 0x00000000002B0eCfbD0496EE71e01257dA0E37DE;
    /// The resolver Mamoru's other session policies are registered under (TimeFramePolicy's record, both chains).
    address constant RESOLVER_REFERENCE = 0x8177451511dE0577b911C254E9551D981C26dc72;
    /// Its UID, read from both chains on 29 Dec 2026: the live record must still say so.
    bytes32 public constant RESOLVER_UID = 0xdbca873b13c783c0c9c6ddfc4280e505580bf6cc3dac83f8a0f7b44acaafca4f;
    address constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    uint16 constant CARDINALITY_STEP = 500;
    /// Observations asked of every pool. V5 needs more than the long window has seconds (1,801 for the 1,800 s in use), held,
    /// at every priced use but an exit; 2,000 is what Base's pools already hold.
    uint16 public constant CARDINALITY_TARGET = 2_000;
    /// The longest TWAP window any Mamoru strategy signs (packages/policy): what `check` holds the pools to.
    uint16 public constant LONG_WINDOW = 1_800;

    /// V3's deployer and guardian (DeployV3.s.sol). The salt nonces the scripts name before this one: 1 V1; 2 MamoruGasPolicy;
    /// 3 V2; 4 V3 and the pause gate bound to V2; 5 the pause gate bound to V3 and, in V4's second round, one of its two
    /// contracts; 6 the other; 7 MamoruGasPolicyV2; 8 V4. Two init codes under one nonce do not collide (the address is made
    /// of both); 9 is new so that the list stays readable.
    address public constant PINNED_DEPLOYER = 0x8F7D5E4F206a91c58132b8f88c629b45d8dcb5A0;
    address public constant PINNED_GUARDIAN = 0xA8E6EF87e612fA5c54668Cc1fF0aC809e1321FdD;
    uint96 public constant PINNED_NONCE = 9;

    /// For each chain, with the pinned deployer, guardian and nonce: keccak256(init code), the CREATE2 address, and
    /// `surroundings`.
    function expected(uint256 chainId) public pure returns (bytes32 initCodeHash, address policy, bytes32 around) {
        if (chainId == 8453) {
            return (
                0x0d8b09be91728e3117a6d7e2279297c8e89b58f327033e7cc98d17d0f977ea05,
                0x2B34c4A22BD193703CF81A5563bB5f8Adf6D197a,
                0xed8c4be0fce000041621140d7183341a4a938dead607cdd00d4cfb7a38abdb21
            );
        }
        if (chainId == 143) {
            return (
                0xdea1270ff1eec17066f72c1605f9136684001dc5879328998b620e6b02713229,
                0xd5AC3a115b1b609346BC9f84B64F578E9C81F21b,
                0xbbffa32b346aa9b425b993e90fe17c27d3e04d245270708eb6c04f53ec8e3d31
            );
        }
        revert("DeployV5: Base (8453) or Monad (143) only");
    }

    /// The gate `run()` applies: refuses any deployer, guardian, nonce, init code or list that does not give the pins.
    function checkPinned(uint256 chainId, address deployer, address guardian, uint96 nonce)
        public
        pure
        returns (address policy)
    {
        require(
            deployer == PINNED_DEPLOYER && guardian == PINNED_GUARDIAN && nonce == PINNED_NONCE, "DeployV5: not pinned"
        );
        Args memory a = argsFor(chainId);
        bytes32 h = keccak256(initCode(guardian, a));
        (bytes32 wantHash, address want, bytes32 around) = expected(chainId);
        require(h == wantHash, "DeployV5: init code hash moved (rebuild or source change): re-pin deliberately");
        policy = predict(deployer, nonce, h);
        require(policy == want, "DeployV5: predicted address is not the pinned one");
        require(surroundings(a) == around, "DeployV5: pools, resolver or vault assets moved: re-pin deliberately");
    }

    /// The pools, the resolver, and each vault's asset.
    function surroundings(Args memory a) public pure returns (bytes32) {
        return keccak256(abi.encode(a.pools, RESOLVER_UID, a.vaults, a.vaultAssets, CARDINALITY_TARGET));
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
        address[] vaultAssets;
        address tokenMessenger;
        address burnToken;
        uint32 destinationDomain;
        address[] pools;
    }

    /// packages/registry/{base,monad}.json, as DeployV3.s.sol `argsFor`, and what is around them (`surroundings`).
    function argsFor(uint256 chainId) public pure returns (Args memory a) {
        if (chainId == 8453) {
            a.npm = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
            a.router = 0x2626664c2603336E57B271c5C0b26F421741e481;
            a.factory = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
            a.vaults = new address[](2);
            a.vaults[0] = 0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61; // gtUSDCp (Gauntlet USDC Prime, MetaMorpho)
            a.vaults[1] = 0xC768c589647798a6EE01A91FdE98EF2ed046DBD6; // waBasUSDC (Aave v3 static aToken v2)
            a.vaultAssets = new address[](2);
            (a.vaultAssets[0], a.vaultAssets[1]) = (USDC_BASE, USDC_BASE);
            a.tokenMessenger = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
            a.burnToken = USDC_BASE;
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
        policy = _deploy(msg.sender, PINNED_NONCE, PINNED_GUARDIAN, argsFor(block.chainid));
        require(policy == want, "DeployV5: deployed address is not the pinned one");
    }

    /// Read only, against the live chain once the transactions landed: the pinned policy with its record and arguments, and
    /// each pool holding, not only having been asked for, more observations than the long window has seconds.
    function verify() external view returns (address policy) {
        policy = checkPinned(block.chainid, PINNED_DEPLOYER, PINNED_GUARDIAN, PINNED_NONCE);
        Args memory a = argsFor(block.chainid);
        _check(policy, PINNED_DEPLOYER, PINNED_GUARDIAN, a);
        for (uint256 i; i < a.pools.length; i++) {
            (,,, uint16 held,,,) = IOraclePool(a.pools[i]).slot0();
            require(held > LONG_WINDOW, "DeployV5: a pool's ring has not grown yet: V5 refuses its entries until it does");
        }
        console2.log("DeployV5: verified", policy);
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

    /// Internal: the only way in is `run()`, through the pins. Skips what an earlier run left done.
    function _deploy(address deployer, uint96 nonce, address guardian, Args memory a) internal returns (address policy) {
        IModuleRegistry r = IModuleRegistry(REGISTRY);
        require(r.findModule(RESOLVER_REFERENCE).resolverUID == RESOLVER_UID, "DeployV5: the resolver moved");
        bytes memory code = initCode(guardian, a);
        policy = predict(deployer, nonce, keccak256(code));
        vm.startBroadcast(deployer);
        if (policy.code.length == 0) {
            address got = r.deployModule(saltFor(deployer, nonce), RESOLVER_UID, code, "", "");
            require(got == policy, "DeployV5: deployed elsewhere");
        } else {
            console2.log("DeployV5: the policy is there already, going on");
        }
        for (uint256 i; i < a.pools.length; i++) {
            _raiseCardinality(a.pools[i]);
        }
        vm.stopBroadcast();
        _check(policy, deployer, guardian, a);
        for (uint256 i; i < a.pools.length; i++) {
            (,,, uint16 held, uint16 next,,) = IOraclePool(a.pools[i]).slot0();
            require(next >= CARDINALITY_TARGET, "DeployV5: ring not raised");
            console2.log("pool, observations held, asked for:", a.pools[i], held, next);
            if (held <= LONG_WINDOW) console2.log("  NOT YET GROWN: `verify()` fails, and V5 refuses entries, until it has");
        }
        console2.log("MamoruActionPolicyV5:", policy);
        console2.log("MamoruV5Depth:", address(MamoruActionPolicyV5(policy).DEPTH()));
        console2.log("MamoruV3Routes:", address(MamoruActionPolicyV5(policy).ROUTES()));
    }

    function _check(address policy, address deployer, address guardian, Args memory a) internal view {
        IModuleRegistry.ModuleRecord memory rec = IModuleRegistry(REGISTRY).findModule(policy);
        require(rec.resolverUID == RESOLVER_UID, "ModuleRecord: unexpected resolver");
        require(rec.sender == deployer, "ModuleRecord: registered by someone else");
        MamoruActionPolicyV5 p = MamoruActionPolicyV5(policy);
        require(p.SMART_SESSION() == SMART_SESSION && p.GUARDIAN() == guardian, "SMART_SESSION, GUARDIAN");
        require(
            address(p.NPM()) == a.npm && p.ROUTER() == a.router && address(p.FACTORY()) == a.factory, "Uniswap contracts"
        );
        require(p.MAX_TWAP_WINDOW() >= LONG_WINDOW && CARDINALITY_TARGET > LONG_WINDOW, "windows");
        require(address(p.DEPTH()).code.length != 0 && p.DEPTH().IMPACT_DIVISOR() == 10, "DEPTH");
        require(
            p.ROUTES().TOKEN_MESSENGER() == a.tokenMessenger && p.ROUTES().BURN_TOKEN() == a.burnToken
                && p.ROUTES().DESTINATION_DOMAIN() == a.destinationDomain,
            "bridge"
        );
        for (uint256 i; i < a.vaults.length; i++) {
            require(p.ROUTES().vaultAsset(a.vaults[i]) == a.vaultAssets[i], "vault asset");
        }
    }

    function _raiseCardinality(address pool) internal {
        (,,,, uint16 next,,) = IOraclePool(pool).slot0();
        while (next < CARDINALITY_TARGET) {
            uint16 n = CARDINALITY_TARGET - next > CARDINALITY_STEP ? next + CARDINALITY_STEP : CARDINALITY_TARGET;
            IOraclePool(pool).increaseObservationCardinalityNext(n);
            next = n;
        }
    }
}
