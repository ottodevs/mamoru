// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {console2} from "forge-std/Test.sol";
import {ConfigId, MintParams, ExactInputSingleParams} from "../src/MamoruActionPolicyV3.sol";
import {MockV3Pool} from "./V5Mocks.sol";
import {V5Fixture} from "./MamoruActionPolicyV5.t.sol";

/**
 * otto/mamoru#410: the engine against the contract, over the same 200 pool states. apps/mamoru-operator/test/op-depth-fixture.ts
 * writes them with what the engine reads of each (policyOpDepth, v5OpRoom) and the operations it would send (fitOpRoom);
 * its bun test fails when that file is not what the engine computes now.
 */
contract V5EngineParityTest is V5Fixture {
    string j;
    uint256[] down;
    uint256[] up;
    uint256[] room;

    function setUp() public {
        _deploy(3000, 60);
        j = vm.readFile(string.concat(vm.projectRoot(), "/test/fixtures/v5-op-depth.json"));
        assertEq(vm.parseJsonUint(j, ".shortWindow"), 300);
        assertEq(vm.parseJsonUint(j, ".longWindow"), 1800);
        down = vm.parseJsonUintArray(j, ".down");
        up = vm.parseJsonUintArray(j, ".up");
        room = vm.parseJsonUintArray(j, ".room");
        _pools();
        _history();
        _nets();
        _configs();
    }

    MockV3Pool[] pools;

    /// One pool for each state, told apart by its fee.
    function _pools() internal {
        uint256[] memory spacing = vm.parseJsonUintArray(j, ".spacing");
        uint256[] memory sp = vm.parseJsonUintArray(j, ".sqrtPriceX96");
        uint256[] memory l = vm.parseJsonUintArray(j, ".liquidity");
        int256[] memory tick = vm.parseJsonIntArray(j, ".tick");
        for (uint256 i; i < sp.length; i++) {
            MockV3Pool p = new MockV3Pool(T0, T1, uint24(i + 1), int24(int256(spacing[i])));
            p.rest(uint160(sp[i]), uint128(l[i]));
            assertEq(p.tick(), tick[i], "the engine's tick is the pool's");
            factory.set(p);
            pools.push(p);
        }
    }

    function _history() internal {
        int256[] memory meanTick = vm.parseJsonIntArray(j, ".meanTick");
        uint256[] memory meanL = vm.parseJsonUintArray(j, ".meanLiquidity");
        uint256[] memory acc = vm.parseJsonUintArray(j, ".accumulator");
        uint256[] memory held = vm.parseJsonUintArray(j, ".held");
        for (uint256 i; i < pools.length; i++) {
            pools[i].setMean(meanL[i]);
            pools[i].setMeanTick(int24(meanTick[i]));
            pools[i].setAccumulator(uint160(acc[i]));
            pools[i].setRing(uint16(held[i]), 65_000);
        }
    }

    function _nets() internal {
        uint256[] memory of_ = vm.parseJsonUintArray(j, ".netOf");
        int256[] memory tick = vm.parseJsonIntArray(j, ".netTick");
        int256[] memory net = vm.parseJsonIntArray(j, ".net");
        for (uint256 i; i < of_.length; i++) {
            pools[of_[i]].setNet(int24(tick[i]), int128(net[i]));
        }
    }

    bool[] in1;
    uint256[] band;

    function _configs() internal {
        in1 = vm.parseJsonBoolArray(j, ".in1");
        band = vm.parseJsonUintArray(j, ".band");
        for (uint256 i; i < pools.length; i++) {
            _enable(
                account, _id(i), _init(address(pools[i]), uint24(band[i]), in1[i], 1, type(uint128).max, type(uint128).max)
            );
        }
    }

    function _id(uint256 i) internal pure returns (ConfigId) {
        return ConfigId.wrap(bytes32(i + 1));
    }

    /// The engine's reading of the bound is the contract's, to the unit, in each direction and for both.
    function test_sameDepth() public view {
        assertEq(pools.length, 200);
        for (uint256 i; i < pools.length; i++) {
            assertEq(_d(i, true, false), down[i], "down");
            assertEq(_d(i, false, true), up[i], "up");
            assertEq(_d(i, true, true), down[i] < up[i] ? down[i] : up[i], "both");
        }
    }

    function _d(uint256 i, bool a, bool b) internal view returns (uint256) {
        return policy.DEPTH().depth(address(pools[i]), T0, T1, uint24(band[i]), 300, 1800, in1[i], a, b);
    }

    /// The contract takes every operation the engine sends, and refuses the ones the engine cut that are over the bound of
    /// their own direction.
    function test_contractTakesWhatTheEngineSends() public {
        uint256[] memory of_ = vm.parseJsonUintArray(j, ".opOf");
        string[] memory kind = vm.parseJsonStringArray(j, ".opKind");
        bool[] memory sent = vm.parseJsonBoolArray(j, ".sent");
        uint256[2][] memory asked = _pairs(".asked0", ".asked1");
        uint256[2][] memory got = _pairs(".sent0", ".sent1");
        (uint256 taken, uint256 refused, uint256 dead) = (0, 0, 0);
        for (uint256 k; k < of_.length; k++) {
            uint256 i = of_[k];
            bytes32 op = keccak256(bytes(kind[k]));
            string memory what = string.concat("case ", vm.toString(i), " ", kind[k]);
            if (room[i] == 0) {
                assertFalse(sent[k], what);
                assertEq(_try(i, op, asked[k]), 1, string.concat(what, ": a pool with no depth"));
                dead++;
                continue;
            }
            if (!sent[k]) continue; // under what an operation is worth sending
            assertEq(_try(i, op, got[k]), 0, string.concat(what, ": the contract refuses what the engine sends"));
            taken++;
            // The op's value as the engine sees it, against what its direction takes. The contract's own value is never less.
            uint256 bound = op == keccak256("sell0") ? down[i] : op == keccak256("sell1") ? up[i] : room[i] * 10 / 8 + 2;
            uint256 a = asked[k][0] + asked[k][1];
            uint256 s = got[k][0] + got[k][1];
            if (a * room[i] / 100 * 99 > bound * s) {
                assertEq(_try(i, op, asked[k]), 1, string.concat(what, ": over the bound, and taken"));
                refused++;
            }
        }
        console2.log("  ops the engine sends, taken:", taken);
        console2.log("  ops over the bound, refused:", refused);
        console2.log("  ops on pools with no depth, refused:", dead);
        assertGt(taken, 300);
        assertGt(refused, 200);
        assertGt(dead, 30);
    }

    function _pairs(string memory a, string memory b) internal view returns (uint256[2][] memory out) {
        uint256[] memory x = vm.parseJsonUintArray(j, a);
        uint256[] memory y = vm.parseJsonUintArray(j, b);
        out = new uint256[2][](x.length);
        for (uint256 k; k < x.length; k++) out[k] = [x[k], y[k]];
    }

    /// checkAction's answer to one operation, as SmartSession asks it, on its own block.
    function _try(uint256 i, bytes32 op, uint256[2] memory a) internal returns (uint256 r) {
        MockV3Pool p = pools[i];
        address target = ROUTER;
        bytes memory data;
        if (op == keccak256("mint")) {
            int24 s = p.tickSpacing();
            int24 mid = p.tick() / s * s;
            target = address(policy);
            data = abi.encodeCall(
                policy.mint,
                (MintParams(T0, T1, p.fee(), mid - 10 * s, mid + 10 * s, a[0], a[1], 0, 0, account, block.timestamp))
            );
        } else {
            (address x, address y) = op == keccak256("sell0") ? (T0, T1) : (T1, T0);
            uint256 amount = a[0] + a[1];
            (uint256 minOut, uint160 limit) = policy.swapBounds(account, address(p), x, amount);
            data = abi.encodeWithSelector(
                0x04e45aaf, ExactInputSingleParams(x, y, p.fee(), account, amount, minOut, limit)
            );
        }
        uint256 snap = vm.snapshotState();
        vm.prank(SS);
        r = policy.checkAction(_id(i), account, target, 0, data);
        vm.revertToState(snap);
    }
}
