// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {MamoruActionPolicyV3} from "../src/MamoruActionPolicyV3.sol";
import {
    V3SetupUserOpsBase,
    V3SetupGasMonad,
    V3SetupModeBase,
    IPool,
    INPMView,
    IPolicyDirect,
    CollectParams,
    DecreaseLiquidityParams
} from "./V3SetupFork.t.sol";
import {console2} from "forge-std/Test.sol";

// otto/mamoru#410: V3's setup-mode suites against MamoruActionPolicyV5: grants enabled inside the Safe setup, then real
// userOps through the EntryPoint under the caps of MamoruGasPolicy (3M verification gas), on the real depth of the pools.

function v5Artifact() pure returns (string memory) {
    return "MamoruActionPolicyV5.sol:MamoruActionPolicyV5";
}

contract V5SetupUserOpsBase is V3SetupUserOpsBase {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }
}

contract V5SetupGasMonad is V3SetupGasMonad {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }
}

contract V5SetupModeBase is V3SetupModeBase {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }

    /// V5: a daily budget over anything the pool holds is accepted both ways, and a swap within the bound passes.
    function test_setupModeDefersM5ToFirstUse() public override {
        Pool memory p = _eth();
        p.perWindow = type(uint128).max / 2;
        p.total = type(uint128).max / 2;
        _init(bytes32(uint256(1)), abi.encode(uint256(3), _initOf(p)));
        assertEq(_swapCheck(bytes32(uint256(1)), 100e6), 0, "setup mode");
        account = makeAddr("enabled later");
        _init(bytes32(uint256(1)), abi.encode(_initOf(p)));
        assertEq(_swapCheck(bytes32(uint256(1)), 100e6), 0, "normal enable");
    }

    /// V5: nothing is deferred, so the first use costs what every use costs (the storage writes aside).
    function test_setupModePassesAtFirstUseWhenLiveStateIsFine() public override {
        _init(bytes32(uint256(1)), abi.encode(uint256(3), _initOf(_eth())));
        for (uint256 k; k < 3; k++) {
            vm.warp(block.timestamp + 2);
            uint256 g = gasleft();
            assertEq(_swapCheck(bytes32(uint256(1)), 50e6), 0);
            console2.log("checkAction(swap) + swapBounds gas:", g - gasleft());
        }
    }

    /// V5: with nothing in the pool, swap, mint and increase are refused at every use; decrease and collect pass.
    function test_deferredRefusesSwapMintIncreaseNeverExits() public override {
        _setupInit(bytes32(uint256(1)), _cfg(300e6));
        (uint256 tokenId, uint128 liq) = _ownerMint();
        vm.mockCall(POOL_ETH, abi.encodeWithSignature("liquidity()"), abi.encode(uint128(1)));
        assertEq(_swapCheck(bytes32(uint256(1)), 100e6), 1, "swap");
        assertEq(_check(address(v3), abi.encodeCall(MamoruActionPolicyV3.mint, (_mintParams()))), 1, "mint");
        assertEq(_check(address(v3), _increaseData(tokenId)), 1, "increase");
        assertEq(_check(NPM, abi.encodeCall(INPMView.collect, (CollectParams(tokenId, account, 1, 1)))), 0, "collect");
        (uint256 m0, uint256 m1) = v3.decreaseMins(account, POOL_ETH, tokenId, liq);
        bytes memory dec =
            abi.encodeWithSelector(bytes4(0x0c49ccbe), DecreaseLiquidityParams(tokenId, liq, m0, m1, block.timestamp));
        assertEq(_check(NPM, dec), 0, "decrease");
    }

    function test_firstMintClearsDeferralThenIncreasePasses() public override {
        _setupInit(bytes32(uint256(1)), _cfg(300e6));
        (uint256 tokenId,) = _ownerMint();
        assertEq(_check(address(v3), abi.encodeCall(MamoruActionPolicyV3.mint, (_mintParams()))), 0, "mint");
        assertEq(_check(address(v3), _increaseData(tokenId)), 0, "increase, same block, within the sum");
    }
}
