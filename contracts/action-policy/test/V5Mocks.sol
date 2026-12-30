// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {TickMath} from "@uniswap/v3-core/contracts/libraries/TickMath.sol";
import {SwapMath} from "@uniswap/v3-core/contracts/libraries/SwapMath.sol";
// Imported for its compiler profile (foundry.toml): SwapMath in a loop needs viaIR.
import {ConfigId as V5Profile} from "../src/MamoruActionPolicyV3.sol";

/// A Uniswap v3 pool whose every reading a test sets by hand: spot, live liquidity, ticks, and what its oracle says about
/// the past (one mean tick and one mean liquidity over any window, which is what a pool at rest answers).
contract MockV3Pool {
    address public token0;
    address public token1;
    uint24 public fee;
    int24 public tickSpacing;

    uint160 public sqrtP;
    int24 public tick;
    uint128 public liquidity;
    uint16 public held = 2_000;
    uint16 public next = 2_000;
    int24 public meanTick;
    uint256 public meanLiquidity;
    /// Where the liquidity accumulator stands now: near its top to show the wrap.
    uint160 public accumulator = 1 << 150;
    mapping(int24 => int128) public net;

    constructor(address t0, address t1, uint24 f, int24 s) {
        (token0, token1, fee, tickSpacing) = (t0, t1, f, s);
    }

    /// Spot, live liquidity and history all at rest at `sqrtPriceX96`.
    function rest(uint160 sqrtPriceX96, uint128 l) external {
        sqrtP = sqrtPriceX96;
        tick = TickMath.getTickAtSqrtRatio(sqrtPriceX96);
        meanTick = tick;
        liquidity = l;
        meanLiquidity = l;
    }

    /// The spot alone moves: the history stays.
    function push(uint160 sqrtPriceX96) external {
        sqrtP = sqrtPriceX96;
        tick = TickMath.getTickAtSqrtRatio(sqrtPriceX96);
    }

    function setLive(uint128 l) external {
        liquidity = l;
    }

    function setMean(uint256 l) external {
        meanLiquidity = l;
    }

    function setMeanTick(int24 t) external {
        meanTick = t;
    }

    function setRing(uint16 h, uint16 n) external {
        (held, next) = (h, n);
    }

    function setAccumulator(uint160 a) external {
        accumulator = a;
    }

    function setNet(int24 t, int128 n) external {
        net[t] = n;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtP, tick, 0, held, next, 0, true);
    }

    function observe(uint32[] calldata ago) external view returns (int56[] memory tc, uint160[] memory spl) {
        tc = new int56[](ago.length);
        spl = new uint160[](ago.length);
        uint256 l = meanLiquidity == 0 ? 1 : meanLiquidity; // the pool divides by max(1, liquidity)
        for (uint256 i; i < ago.length; i++) {
            tc[i] = int56(1e12) - int56(meanTick) * int56(uint56(ago[i]));
            unchecked {
                spl[i] = accumulator - uint160((uint256(ago[i]) << 128) / l);
            }
        }
    }

    function ticks(int24 t) external view returns (uint128, int128, uint256, uint256, int56, uint160, uint32, bool) {
        return (0, net[t], 0, 0, 0, 0, 0, net[t] != 0);
    }

    /// The price after selling `amountIn` (no fee: a fee only makes it move less), with the pool's own step
    /// (SwapMath.computeSwapStep) over its own ticks. The reference the policy's bound is checked against.
    function priceAfter(bool zeroForOne, uint256 amountIn) external view returns (uint160 p) {
        p = sqrtP;
        int256 l = int256(uint256(liquidity));
        int256 left = int256(amountIn);
        int24 b = tick / tickSpacing * tickSpacing;
        if (tick < 0 && tick % tickSpacing != 0) b -= tickSpacing;
        if (!zeroForOne) b += tickSpacing;
        while (left > 0) {
            if (b < TickMath.MIN_TICK || b > TickMath.MAX_TICK) return p;
            uint160 target = TickMath.getSqrtRatioAtTick(b);
            uint256 used;
            (p, used,,) = SwapMath.computeSwapStep(p, target, l > 0 ? uint128(uint256(l)) : 0, left, 0);
            left -= int256(used);
            if (p != target) return p;
            l = zeroForOne ? l - net[b] : l + net[b];
            b = zeroForOne ? b - tickSpacing : b + tickSpacing;
        }
    }
}

contract MockFactory {
    mapping(bytes32 => address) internal _pools;

    function set(MockV3Pool p) external {
        _pools[keccak256(abi.encode(p.token0(), p.token1(), p.fee()))] = address(p);
    }

    function getPool(address a, address b, uint24 f) external view returns (address) {
        return _pools[keccak256(abi.encode(a, b, f))];
    }
}

/// The position manager, reduced to one position per tokenId that the test writes.
contract MockNPM {
    struct Pos {
        address owner;
        address token0;
        address token1;
        uint24 fee;
        int24 lower;
        int24 upper;
        uint128 liquidity;
    }

    mapping(uint256 => Pos) internal _pos;

    function set(uint256 id, Pos calldata p) external {
        _pos[id] = p;
    }

    function ownerOf(uint256 id) external view returns (address) {
        return _pos[id].owner;
    }

    /// The manager's twelve return values, as one static struct: the same encoding.
    struct Full {
        uint96 nonce;
        address operator;
        address token0;
        address token1;
        uint24 fee;
        int24 lower;
        int24 upper;
        uint128 liquidity;
        uint256[4] rest;
    }

    function positions(uint256 id) external view returns (Full memory f) {
        Pos memory p = _pos[id];
        (f.token0, f.token1, f.fee) = (p.token0, p.token1, p.fee);
        (f.lower, f.upper, f.liquidity) = (p.lower, p.upper, p.liquidity);
    }
}
