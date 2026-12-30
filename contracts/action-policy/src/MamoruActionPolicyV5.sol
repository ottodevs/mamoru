// SPDX-License-Identifier: GPL-2.0-or-later
// GPL because it links Uniswap's TickMath, FullMath, OracleLibrary and LiquidityAmounts (GPL-2.0-or-later), as V3.
pragma solidity ^0.8.28;

import {IUniswapV3Pool} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol";
import {IUniswapV3Factory} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Factory.sol";
import {FullMath} from "@uniswap/v3-core/contracts/libraries/FullMath.sol";
import {TickMath} from "@uniswap/v3-core/contracts/libraries/TickMath.sol";
import {OracleLibrary} from "@uniswap/v3-periphery/contracts/libraries/OracleLibrary.sol";
import {LiquidityAmounts} from "@uniswap/v3-periphery/contracts/libraries/LiquidityAmounts.sol";
// The types, the interfaces and the vault and bridge checks are V3's own: V3 and V5 compile with the same settings
// (foundry.toml), so importing that file changes neither.
import {
    ConfigId,
    IActionPolicy,
    IERC20Min,
    INPM,
    MintParams,
    ExactInputSingleParams,
    DecreaseLiquidityParams,
    CollectParams,
    IncreaseLiquidityParams,
    MamoruV3Routes
} from "./MamoruActionPolicyV3.sol";

/**
 * @title MamoruV5Depth (otto/mamoru#410): how much value may go through a Uniswap v3 pool, for MamoruActionPolicyV5. In its
 * own contract so V5 stays under EIP-170; V5's constructor creates it. No state, no owner.
 *
 *   depth(n) = what a swap must sell into the pool, from its exact spot price, to move that price n ticks
 *   op       = depth(N), N = max(bandTicks / IMPACT_DIVISOR, 1): the most one operation may be worth
 *   flow     = depth(bandTicks): the most an account may move in one long TWAP window
 *
 * walked over the pool's own tick boundaries as its swap does. For everything but an exit, the liquidity of each segment is
 * capped at the pool's mean in-range liquidity over the short TWAP window. An exit (a swap into the budget token) reads
 * the live liquidity alone and has no flow limit. Every rounding is down, against the operation. 0 refuses.
 *
 * What an attacker can do to the capped reading, and why it does not help (tests: test/MamoruActionPolicyV5.t.sol):
 *  - liquidity added in the same block (JIT), in range or on the ticks next to it: the cap does not see it. The pool
 *    writes its accumulator with the liquidity BEFORE the change, so liquidity counts only for the seconds it has
 *    stood, and the mean is harmonic: a huge amount for t of W seconds raises it by at most W / (W - t).
 *  - liquidity removed: the live liquidity counts when it is under the mean.
 *  - the spot pushed: V5 already refuses a spot outside its TWAP range; inside it, the walk starts at the pushed price
 *    and the cap is still the pool's mean.
 * What it does not see: liquidity that leaves between validation and execution (contracts/action-policy/SECURITY.md).
 */
contract MamoruV5Depth {
    /// The impact limit of one operation: a tenth of the config's band, at least one tick (1 tick = 0.01 %). Bands in
    /// production: 100 ticks on the volatile pools -> 10 ticks (0.10 %); 10 on the stable one -> 1 tick (0.01 %).
    uint24 public constant IMPACT_DIVISOR = 10;

    uint256 internal constant Q96 = 1 << 96;

    function impactTicks(uint24 bandTicks) public pure returns (uint24 n) {
        n = bandTicks / IMPACT_DIVISOR;
        if (n == 0) n = 1;
    }

    /**
     * @param window seconds of the mean liquidity (the config's short TWAP window).
     * @param long the config's long TWAP window: the pool must hold more observations than it has seconds. With one a
     * second (at most one is written per timestamp), n observations reach back n - 1 seconds from the last, and the last
     * can be of this very timestamp; under that a dust swap per second erases the history (T6 L-4). It is the ring held
     * (`observationCardinality`), not the one asked for (`observationCardinalityNext`), which anyone can raise at any
     * time. A ring that has just grown holds slots nobody has written yet: that is `observe`'s to refuse (`OLD`), in the
     * policy's own price check.
     * @param in1 the unit of the result: token1, else token0.
     * @param down, up the direction(s) to measure (token0 sold, token1 sold); the smaller one when both.
     * @param exit a swap into the budget token: the live liquidity as it is, no ring, no flow limit.
     */
    function depth(
        address pool,
        address token0,
        address token1,
        uint24 bandTicks,
        uint32 window,
        uint32 long,
        bool in1,
        bool down,
        bool up,
        bool exit
    ) external view returns (uint256 op, uint256 flow) {
        uint256 cap = type(uint256).max;
        if (!exit) {
            (,,, uint16 held,,,) = IUniswapV3Pool(pool).slot0();
            if (held <= long) return (0, 0);
            cap = _meanLiquidity(pool, window);
        }
        op = _worth(pool, token0, token1, cap, impactTicks(bandTicks), in1, down, up);
        flow = exit ? type(uint256).max : _worth(pool, token0, token1, cap, bandTicks, in1, down, up);
    }

    /// depth(n) in the budget token: the smaller of the directions asked for.
    function _worth(address pool, address token0, address token1, uint256 cap, uint24 n, bool in1, bool down, bool up)
        internal
        view
        returns (uint256 d)
    {
        (uint160 sp, int24 tick,,,,,) = IUniswapV3Pool(pool).slot0();
        d = type(uint256).max;
        if (down) {
            uint256 x = _walk(pool, sp, tick, cap, n, false);
            // The other token is valued at the end of the move, where it is worth least.
            if (in1) x = OracleLibrary.getQuoteAtTick(_clamp(tick - int24(n)), uint128(x), token0, token1);
            d = x;
        }
        if (up) {
            uint256 x = _walk(pool, sp, tick, cap, n, true);
            if (!in1) x = OracleLibrary.getQuoteAtTick(_clamp(tick + int24(n) + 1), uint128(x), token1, token0);
            if (x < d) d = x;
        }
    }

    /// Harmonic mean of the in-range liquidity over the last `window` seconds, from the pool's own accumulator (as
    /// OracleLibrary.consult), rounded down. The pool floors its accumulator at each observation, at most one a second,
    /// so the difference may read up to `window` units short (and the mean that much high): they are added back. The
    /// accumulator wraps by design: the subtraction is unchecked.
    function _meanLiquidity(address pool, uint32 window) internal view returns (uint256) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        (, uint160[] memory s) = IUniswapV3Pool(pool).observe(ago);
        uint160 delta;
        unchecked {
            delta = s[1] - s[0];
        }
        return delta == 0 ? 0 : (uint256(window) << 128) / (uint256(delta) + window + 1);
    }

    /// What selling into `pool` takes to move its price `n` ticks from `sp` (token1 moves it up, token0 down), at most
    /// type(uint128).max. At most n / tickSpacing + 2 steps: 12 for a production pool's band.
    function _walk(address pool, uint160 sp, int24 tick, uint256 cap, uint24 n, bool up)
        internal
        view
        returns (uint256 d)
    {
        IUniswapV3Pool v = IUniswapV3Pool(pool);
        uint160 end;
        {
            // TickMath rounds up: dividing by the ratio of -n on the way up and multiplying by it, rounded up, on the
            // way down both stop at or before n ticks.
            uint160 r = TickMath.getSqrtRatioAtTick(-int24(n));
            uint256 e = up ? FullMath.mulDiv(sp, Q96, r) : FullMath.mulDivRoundingUp(sp, r, Q96);
            if (e > TickMath.MAX_SQRT_RATIO) e = TickMath.MAX_SQRT_RATIO;
            if (e < TickMath.MIN_SQRT_RATIO) e = TickMath.MIN_SQRT_RATIO;
            end = uint160(e);
        }
        int256 liq = int256(uint256(v.liquidity()));
        int24 spacing = v.tickSpacing();
        int24 b = tick / spacing * spacing; // the boundary at or below the spot
        if (tick < 0 && tick % spacing != 0) b -= spacing;
        if (up) b += spacing;
        while (true) {
            uint160 sb = TickMath.getSqrtRatioAtTick(_clamp(b));
            bool last = up ? sb >= end : sb <= end;
            if (last) sb = end;
            uint256 l = liq > 0 ? uint256(liq) : 0;
            if (l > cap) l = cap;
            d += up
                ? LiquidityAmounts.getAmount1ForLiquidity(sp, sb, uint128(l))
                : LiquidityAmounts.getAmount0ForLiquidity(sb, sp, uint128(l));
            if (last) return d > type(uint128).max ? type(uint128).max : d;
            (, int128 net,,,,,,) = v.ticks(b);
            liq = up ? liq + net : liq - net;
            sp = sb;
            b = up ? b + spacing : b - spacing;
        }
    }

    /// What the position manager takes of (a0, a1) for a mint or increase over [lower, upper] at the pool's spot, rounded
    /// down. V3's own calculation (LeftClaw M-2), here for the room.
    function taken(address pool, int24 lower, int24 upper, uint256 a0, uint256 a1)
        external
        view
        returns (uint256, uint256)
    {
        (uint160 spot,,,,,,) = IUniswapV3Pool(pool).slot0();
        uint160 sa = TickMath.getSqrtRatioAtTick(lower);
        uint160 sb = TickMath.getSqrtRatioAtTick(upper);
        return LiquidityAmounts.getAmountsForLiquidity(
            spot, sa, sb, LiquidityAmounts.getLiquidityForAmounts(spot, sa, sb, a0, a1)
        );
    }

    function _clamp(int24 t) internal pure returns (int24) {
        if (t > TickMath.MAX_TICK) return TickMath.MAX_TICK;
        if (t < TickMath.MIN_TICK) return TickMath.MIN_TICK;
        return t;
    }
}

/**
 * @title MamoruActionPolicyV5 (otto/mamoru#410). Not deployed.
 * @notice MamoruActionPolicyV3 with one rule changed. V3 (LeftClaw M-5) compares the session's whole daily budget
 * (`perWindow`) with the pool's depth at one instant: at enable, or at the first priced use of a config enabled in the
 * account's setup. In a pool of ~7.5k USDC of depth over the band, a 15k daily budget therefore refuses a 449 USDC swap
 * that moves the price a few ticks, and a pool that is thin for a moment refuses the owner's approval. Here the depth is
 * read at each use, and bounds two things (MamoruV5Depth):
 *  - the operation: each swap, mint and increase is worth at most what moves the pool's live price N ticks, summed over
 *    every priced call of the account in the pool at the same block timestamp, so neither a batch nor a block can hold
 *    several of them side by side;
 *  - the flow: what those calls add up to over the last long TWAP window is at most what moves the price a whole band, so
 *    that a session's own trades do not walk a pool, and the averages the price range is made of, faster than that;
 *  - both are measured at validation. Liquidity that was in the pool then and is gone when the call runs (the account's own
 *    decrease, or somebody else's operation before it in the bundle) was counted all the same: such a call can go to the
 *    edge of the price range, and a session that repeats it walks the pool at the pace of the averages. At execution only
 *    the swap's own limit and minimum hold;
 *  - the 24 h budget and the approval's total keep their own accounting and are never compared with the depth, so
 *    enabling does not depend on how much the pool holds at that moment;
 *  - an exit (a swap into the budget token) reads the live liquidity without the average, waits for no flow and no ring:
 *    a pool gone thin does not hold the account in the other token. It counts in the flow, and in the budget as in V3;
 *  - every other priced use, not only an enable, needs the pool to hold more observations than the long window's seconds.
 * Everything else is V3's code: the price range from two TWAPs and the anchor, the spot check, the swap minimum and
 * limit, the recipients, the admitted positions, the renewals, the guardian's pause, the vault and bridge families,
 * the Init encoding (and its setup mode). Decrease, collect and burn never read the depth, the ring or the budget.
 * V3's description (src/MamoruActionPolicyV3.sol) holds for those. What this version gives up against V3, and the rest
 * of the threat model: contracts/action-policy/SECURITY.md.
 */
contract MamoruActionPolicyV5 is IActionPolicy {
    uint256 internal constant VALIDATION_SUCCESS = 0;
    uint256 internal constant VALIDATION_FAILED = 1;

    bytes4 internal constant APPROVE = 0x095ea7b3; // approve(address,uint256)
    bytes4 internal constant EXACT_INPUT_SINGLE = 0x04e45aaf; // SwapRouter02 exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))
    bytes4 internal constant DECREASE = 0x0c49ccbe; // decreaseLiquidity((uint256,uint128,uint256,uint256,uint256))
    bytes4 internal constant COLLECT = 0xfc6f7865; // collect((uint256,address,uint128,uint128))
    bytes4 internal constant BURN = 0x42966c68; // burn(uint256)
    bytes4 internal constant MULTICALL_DEADLINE = 0x5ae401dc; // SwapRouter02 multicall(uint256,bytes[])

    /// First word of a non-V2 Init: `abi.encode(uint256 family, uint64 generation)` for the vault and bridge families,
    /// `abi.encode(uint256 FAMILY_UNISWAP_AT_SETUP, Init)` for a Uniswap action enabled inside the account's setup.
    uint256 public constant FAMILY_VAULTS = 1;
    uint256 public constant FAMILY_BRIDGE = 2;
    uint256 public constant FAMILY_UNISWAP_AT_SETUP = 3;
    /// `Binding.pool` of a session action of the vault and bridge families: never a pool (no code), never REVOKED.
    address internal constant VAULTS = address(2);
    address internal constant BRIDGE = address(3);

    /// Hard bounds on owner-signed Init values (T6 I-2): the owner taps a hash the operator built.
    uint32 public constant MIN_TWAP_WINDOW = 600;
    /// A pool holds at most 65,535 observations (uint16), and V5 wants more of them than the window has seconds.
    uint32 public constant MAX_TWAP_WINDOW = type(uint16).max - 1;
    uint32 public constant MIN_SHORT_WINDOW = 60;
    uint24 public constant MIN_BAND = 2;
    uint24 public constant MAX_BAND = 500;
    uint32 public constant MIN_BUDGET_WINDOW = 3_600;
    uint64 public constant MAX_GENERATION = type(uint32).max;
    /// LeftClaw H-1: the first enable at this deployment may jump (a migration carries the old generation), but only
    /// this far, so no Init can park an account at MAX_GENERATION and freeze every later renewal.
    uint64 public constant MAX_FIRST_GENERATION = type(uint16).max;
    /// LeftClaw M-1: the long window is at least this many short windows (production: 1800 s / 300 s = 6), so the two
    /// TWAPs keep apart enough for the range to empty under a held push.
    uint32 public constant MIN_WINDOW_RATIO = 4;
    uint256 public constant MAX_ADMIT = 64;
    /// LeftClaw M-4: an `Init.admit` entry with this bit set revokes the tokenId in the low bits (NPM tokenIds never
    /// reach it), so the Init struct and its encoding stay those of the deployed policy.
    uint256 public constant REVOKE_FLAG = 1 << 255;
    /// `admittedPool` of a revoked tokenId: never a pool, so it never matches, and a later `admit` of it is skipped (an
    /// operator that still lists it cannot undo the owner's revocation, nor block a renewal by naming it).
    address internal constant REVOKED = address(1);
    /// Six parts cover the window and the seventh is the one being written.
    uint256 internal constant FLOW_PARTS = 7;

    address public immutable SMART_SESSION;
    /// Revoke-only watchdog key: may pause and unpause an account's session actions, nothing else. It cannot enable or
    /// widen an envelope, move a token or touch a position; a compromised guardian can only stop the engine, and the
    /// owner's next renewal ends any pause. address(0) = no guardian.
    address public immutable GUARDIAN;
    INPM public immutable NPM;
    address public immutable ROUTER;
    IUniswapV3Factory public immutable FACTORY;
    /// The vault allowlist and the bridge (V3's MamoruV3Routes, unchanged), created by this constructor.
    MamoruV3Routes public immutable ROUTES;
    /// The per-operation depth reading (MamoruV5Depth above), created by this constructor.
    MamoruV5Depth public immutable DEPTH;

    /// Owner-signed init data of one session action (abi.encode of this struct). Every action of every session of a
    /// pool in one generation must carry the same values (only `admit` may differ); see `ConfigMismatch`.
    struct Init {
        address pool; // the one pool the grant covers (a Uniswap v3 factory pool)
        uint32 twapWindow; // seconds, the long TWAP (1,800 in production)
        uint32 twapShortWindow; // seconds, the short TWAP (300 in production); MIN_SHORT_WINDOW <= short < long
        uint24 bandTicks; // max distance of any execution price from the range built from both TWAPs (1 tick = 1 bp)
        uint64 generation; // approval number of the account; a higher one retires every lower one
        int24 anchorTick; // fixed reference the range is clipped to (T6 H-1; parity for a stable pair)...
        uint24 anchorBand; // ...+- this many ticks; 0 = no anchor (volatile pools)
        bool budgetIn1; // budget unit: false = token0 units, true = token1 units (the pool's stable token)
        uint32 budgetWindow; // seconds for the bucket to refill from empty to `perWindow`
        uint128 perWindow; // bucket capacity, in budget units
        uint128 total; // spend over the whole approval (this generation), in budget units
        uint256[] admit; // positions the owner admits at enable (minted outside this deployment), T6 M-4
    }

    /// Per account and pool: everything `checkAction`, `mint` and the views use. Written only at enable.
    struct Config {
        uint32 twapWindow;
        uint32 twapShortWindow;
        uint24 bandTicks;
        uint64 generation;
        bool budgetIn1;
        uint32 budgetWindow;
        int24 anchorTick;
        uint24 anchorBand;
        uint128 perWindow;
        uint128 total;
        bytes32 initHash; // keccak of the Init without `admit`: a same-generation re-init must match it
    }

    /// Per ConfigId (one session action): which pool and generation it was enabled for.
    struct Binding {
        address pool;
        uint64 generation;
    }

    struct PoolInfo {
        address token0;
        address token1;
        uint24 fee;
    }

    /// Token-bucket state. `debt` is what is spent and not yet refilled (it carries across generations, T6 L-5);
    /// `total` is the spend of `generation` (it resets when the generation changes).
    struct Spend {
        uint64 generation;
        uint64 updatedAt;
        bool in1;
        uint128 debt;
        uint128 total;
    }

    /// Value (budget units) of the priced calls validated at timestamp `at`.
    struct OpSpend {
        uint64 at;
        uint192 value;
    }

    /// One part of the flow of the last long window: what was validated in it, and when the last of it was.
    struct Part {
        uint64 at;
        uint192 value;
    }

    mapping(ConfigId => mapping(address account => Binding)) internal _binding;
    mapping(address account => uint64) public generationOf;
    mapping(address account => mapping(address pool => Config)) internal _config;
    mapping(address account => mapping(address pool => Spend)) internal _spend;
    /// tokenId => pool, for positions minted through `mint` with this account as recipient, or admitted at enable.
    /// It survives renewals (a position minted while a renewal was being prepared stays manageable); an owner-signed
    /// Init revokes one explicitly and for good (REVOKE_FLAG, LeftClaw M-4): it is then REVOKED.
    mapping(address account => mapping(uint256 tokenId => address pool)) public admittedPool;
    mapping(address pool => PoolInfo) internal _pool;
    /// generation + 1 at the time of the pause; 0 = not paused. A renewal (a higher generation) ends it by itself.
    mapping(address account => uint64) public pausedAt;
    /// Value of the priced calls of one block timestamp, against the per-operation bound (#410). SmartSession validates
    /// every call of a batch before it executes any, so each one sees the pool as it was before the batch: without this
    /// sum, n calls of the largest size would move the price n times the limit. Keyed pool first, account last: slot
    /// keccak(account ‖ keccak(pool ‖ n)), associated with the account under ERC-7562 (as V3's `_pending`).
    mapping(address pool => mapping(address account => OpSpend)) internal _opSpend;
    /// The flow of the last long window, in FLOW_PARTS parts of a sixth of it each (`_moved`, `_record`). Same slot rule.
    mapping(address pool => mapping(address account => Part[FLOW_PARTS])) internal _flow;

    uint256 private _locked = 1;

    event PolicySet(ConfigId id, address multiplexer, address account);
    event Admitted(address indexed account, address indexed pool, uint256 indexed tokenId);
    event Revoked(address indexed account, address indexed pool, uint256 indexed tokenId);
    event Paused(address indexed account, uint64 generation);
    event Unpaused(address indexed account);

    error PolicyNotInitialized(ConfigId id, address multiplexer, address account);
    error OnlySmartSession();
    error NotAFactoryPool(address pool);
    error StaleGeneration(uint64 given, uint64 current);
    error BadInit(uint256 field);
    error ConfigMismatch(address pool, uint64 generation);
    error ObservationCardinalityTooLow(uint16 cardinalityNext, uint32 twapWindow);
    error NotAdmissible(uint256 tokenId);
    error NoConfig(address account, address pool);
    error NotAdmitted(uint256 tokenId);
    error WrongRecipient();
    error RangeEmpty(int24 twapLong, int24 twapShort);
    error SpotOutsideRange(uint160 sqrtPriceX96, int24 lo, int24 hi);
    error Reentrancy();
    error TransferFailed();
    error OnlyGuardian();
    error AccountPaused(address account);

    /// @param vaults, tokenMessenger, burnToken, destinationDomain: MamoruV3Routes' constructor arguments.
    constructor(
        address smartSession,
        address npm,
        address router,
        address factory,
        address guardian,
        address[] memory vaults,
        address tokenMessenger,
        address burnToken,
        uint32 destinationDomain
    ) {
        SMART_SESSION = smartSession;
        GUARDIAN = guardian;
        NPM = INPM(npm);
        ROUTER = router;
        FACTORY = IUniswapV3Factory(factory);
        ROUTES = new MamoruV3Routes(vaults, tokenMessenger, burnToken, destinationDomain, router, npm);
        DEPTH = new MamoruV5Depth();
    }

    function supportsInterface(bytes4 interfaceID) external pure returns (bool) {
        return interfaceID == 0x01ffc9a7 // IERC165
            || interfaceID == IActionPolicy.checkAction.selector // SmartSession checks the action-policy selector
            || interfaceID == IActionPolicy.initializeWithMultiplexer.selector;
    }

    // ---------------------------------------------------------------- init (owner-signed, via SmartSession)

    function initializeWithMultiplexer(address account, ConfigId configId, bytes calldata initData) external {
        // Account-level state (generation, budgets, admitted set) must never be writable by an arbitrary
        // "multiplexer", unlike UniActionPolicy's purely per-multiplexer storage. SmartSession calls this only from
        // `enableSessions` (owner-executed) or an ENABLE-mode userOp (owner-signed enable data); account == msg.sender
        // of SmartSession there, so a session key can neither reach this nor add to `admit`.
        if (msg.sender != SMART_SESSION) revert OnlySmartSession();
        uint256 w = initData.length >= 32 ? uint256(bytes32(initData[:32])) : 0;
        Init memory i;
        // #116 T1, setup mode: an Init enabled inside the account's setup must not depend on live market state, or a
        // frozen initializer could become undeployable on a chain where funds already wait at its address (bridged
        // there). Nothing is owed for it: the observations and the pool's depth are checked at every use they bound
        // (`_priced`), whatever the mode; the owner signs it like any other Init field.
        bool atSetup = w == FAMILY_UNISWAP_AT_SETUP;
        if (atSetup) {
            (, i) = abi.decode(initData, (uint256, Init));
            if (i.admit.length != 0) revert BadInit(13); // admission reads the position manager: never at setup
        } else if (w != 0x20) {
            _initFamily(account, configId, initData);
            return;
        } else {
            i = abi.decode(initData, (Init));
        }
        // Pool identity only (token0, token1, fee, the factory's mapping): immutable once the pool exists.
        PoolInfo memory p = _poolInfo(i.pool); // refuses a non-factory pool, caches token0/token1/fee
        _validate(i);
        _stepGeneration(account, i.generation);

        // The mode is part of the config's hash: one (account, pool, generation) is either all setup mode or all
        // normal, so a second enable with the other tag reverts (ConfigMismatch), whatever the market.
        bytes32 h = keccak256(abi.encode(_initHash(i), atSetup));
        Config storage c = _config[account][i.pool];
        bool same = c.twapWindow != 0 && c.generation == i.generation;
        // Setup mode only for the account's first config of this pool (and its same-generation siblings, which the
        // hash then binds to setup mode too): a renewal always checks the ring at enable.
        if (atSetup && c.twapWindow != 0 && !same) revert BadInit(14);
        // T6 L-4 at enable, outside setup; after the mode check, so a mixed list fails the same way on any day.
        if (same && c.initHash != h) revert ConfigMismatch(i.pool, i.generation);
        if (!atSetup) _requireCardinality(i.pool, i.twapWindow);
        if (!same) {
            // No depth check here (#410): `perWindow` is what the session may move in a day, the depth is what the pool
            // holds in one instant, and arbitrage refills it between blocks. The depth bounds each operation and the
            // flow of the last half hour, where they are used (`_priced`).
            Config memory old = c;
            _config[account][i.pool] = Config({
                twapWindow: i.twapWindow,
                twapShortWindow: i.twapShortWindow,
                bandTicks: i.bandTicks,
                generation: i.generation,
                budgetIn1: i.budgetIn1,
                budgetWindow: i.budgetWindow,
                anchorTick: i.anchorTick,
                anchorBand: i.anchorBand,
                perWindow: i.perWindow,
                total: i.total,
                initHash: h
            });
            Spend storage s = _spend[account][i.pool];
            // Budget unit changed (never in practice: always the pool's stable token): spend in the old unit cannot
            // be carried, so start with an empty bucket instead of a full one, and with the operation and the flow full.
            if (s.in1 != i.budgetIn1) {
                if (s.updatedAt != 0) {
                    (s.debt, s.updatedAt) = (i.perWindow, uint64(block.timestamp));
                    _record(account, i.pool, i.twapWindow, type(uint128).max, type(uint128).max);
                }
                s.in1 = i.budgetIn1;
            } else if (old.budgetWindow != 0 && s.debt != 0) {
                // Settle the refill so far at the old rate, so the clamp below compares the debt as it is now.
                (uint256 d,) = _bucket(s, old);
                (s.debt, s.updatedAt) = (uint128(d), uint64(block.timestamp));
            }
            // LeftClaw M-3: a renewal that lowers perWindow carries at most a full bucket, refilling from now, never
            // a debt above the new capacity (which would refuse every charge for weeks).
            if (s.debt > i.perWindow) (s.debt, s.updatedAt) = (i.perWindow, uint64(block.timestamp));
        }
        _binding[configId][account] = Binding({pool: i.pool, generation: i.generation});
        for (uint256 k; k < i.admit.length; k++) {
            uint256 id = i.admit[k];
            if (id & REVOKE_FLAG == 0) {
                _admitAtEnable(account, i.pool, p, id);
            } else {
                id ^= REVOKE_FLAG;
                address was = admittedPool[account][id];
                if (was != REVOKED) {
                    // Admitted under another pool: that pool's Init revokes it, never this one silently.
                    if (was != i.pool && was != address(0)) revert NotAdmissible(id);
                    admittedPool[account][id] = REVOKED;
                    emit Revoked(account, i.pool, id);
                }
            }
        }
        emit PolicySet(configId, msg.sender, account);
    }

    /// The vault and bridge families: `abi.encode(uint256 family, uint64 generation)`. Nothing else to configure: the
    /// vault list, the bridge's messenger, token and domain are this deployment's immutables, and the grant's own
    /// actions (target + selector) name which vaults the session may call at all.
    function _initFamily(address account, ConfigId configId, bytes calldata initData) internal {
        (uint256 family, uint64 generation) = abi.decode(initData, (uint256, uint64));
        address kind;
        if (family == FAMILY_VAULTS) kind = VAULTS;
        else if (family == FAMILY_BRIDGE && ROUTES.TOKEN_MESSENGER() != address(0)) kind = BRIDGE;
        else revert BadInit(12);
        if (generation > MAX_GENERATION) revert BadInit(4);
        _stepGeneration(account, generation);
        _binding[configId][account] = Binding({pool: kind, generation: generation});
        emit PolicySet(configId, msg.sender, account);
    }

    function _stepGeneration(address account, uint64 g) internal {
        uint64 current = generationOf[account];
        if (g < current) revert StaleGeneration(g, current);
        // A jump of more than one is allowed only on the first enable at this deployment (a migration carries the
        // old deployment's generation); after that, renewals step by one, so nobody can burn the number space.
        if (current != 0 && g > current + 1) revert BadInit(4);
        if (current == 0 && g > MAX_FIRST_GENERATION) revert BadInit(4); // LeftClaw H-1
        if (g > current) generationOf[account] = g;
    }

    // ---------------------------------------------------------------- validation (SmartSession -> policy)

    function checkAction(ConfigId id, address account, address target, uint256 value, bytes calldata data)
        external
        returns (uint256)
    {
        if (msg.sender != SMART_SESSION) return VALIDATION_FAILED;
        Binding memory b = _binding[id][account];
        if (b.pool == address(0)) revert PolicyNotInitialized(id, msg.sender, account);
        if (b.generation != generationOf[account]) return VALIDATION_FAILED; // retired by a renewal
        if (isPaused(account)) return VALIDATION_FAILED; // the guardian stopped this account's session actions
        if (value != 0 || data.length < 4) return VALIDATION_FAILED;
        bytes4 sel = bytes4(data[:4]);
        if (b.pool == VAULTS) return ROUTES.checkVault(account, target, data);
        if (b.pool == BRIDGE) return ROUTES.checkBridge(account, target, data);
        Config memory c = _config[account][b.pool];
        PoolInfo memory p = _pool[b.pool];

        if (target == ROUTER && sel == EXACT_INPUT_SINGLE) {
            return _checkSwap(account, b.pool, c, p, abi.decode(data[4:], (ExactInputSingleParams)));
        }
        if (target == address(this) && sel == this.mint.selector) {
            MintParams memory m = abi.decode(data[4:], (MintParams));
            if (m.token0 != p.token0 || m.token1 != p.token1 || m.fee != p.fee || m.recipient != account) {
                return VALIDATION_FAILED;
            }
            return _checkProvide(
                account,
                b.pool,
                c,
                p,
                m.amount0Desired,
                m.amount1Desired,
                m.tickLower,
                m.tickUpper,
                m.amount0Min,
                m.amount1Min
            );
        }
        if (target == address(this) && sel == this.increase.selector) {
            IncreaseLiquidityParams memory n = abi.decode(data[4:], (IncreaseLiquidityParams));
            // #171: only a position admitted for this account and pool that the account still owns.
            if (!_isAdmitted(account, b.pool, n.tokenId)) return VALIDATION_FAILED;
            (int24 lower, int24 upper) = _ticksOf(n.tokenId);
            return _checkProvide(
                account, b.pool, c, p, n.amount0Desired, n.amount1Desired, lower, upper, n.amount0Min, n.amount1Min
            );
        }
        if (target == address(NPM) && sel == DECREASE) {
            DecreaseLiquidityParams memory d = abi.decode(data[4:], (DecreaseLiquidityParams));
            if (!_isAdmitted(account, b.pool, d.tokenId)) return VALIDATION_FAILED;
            (bool ok, int24 lo, int24 hi) = _range(c, b.pool, false); // LeftClaw M-6: the anchor never locks an exit
            if (!ok) return VALIDATION_FAILED;
            (uint256 min0, uint256 min1) = _decreaseMins(lo, hi, d.tokenId, d.liquidity);
            return d.amount0Min >= min0 && d.amount1Min >= min1 ? VALIDATION_SUCCESS : VALIDATION_FAILED;
        }
        if (target == address(NPM) && sel == COLLECT) {
            CollectParams memory k = abi.decode(data[4:], (CollectParams));
            return
                _isAdmitted(account, b.pool, k.tokenId) && k.recipient == account
                    ? VALIDATION_SUCCESS
                    : VALIDATION_FAILED;
        }
        if (target == address(NPM) && sel == BURN) {
            uint256 tokenId = abi.decode(data[4:], (uint256));
            return _isAdmitted(account, b.pool, tokenId) ? VALIDATION_SUCCESS : VALIDATION_FAILED;
        }
        if (target == ROUTER && sel == MULTICALL_DEADLINE) {
            // The engine's swap deadline (#140): multicall(deadline, []) executes nothing and reverts once the block is
            // past `deadline`. Only the exact empty encoding passes (selector, deadline, offset 0x40, length 0: 100
            // bytes); it is here, after the generation and pause checks, so a retired or paused grant cannot spend uses
            // on it either.
            return data.length == 100 && uint256(bytes32(data[36:68])) == 0x40 && uint256(bytes32(data[68:100])) == 0
                ? VALIDATION_SUCCESS
                : VALIDATION_FAILED;
        }
        if (sel == APPROVE && (target == p.token0 || target == p.token1)) {
            (address spender,) = abi.decode(data[4:], (address, uint256));
            // Caps on the amount stay in UniActionPolicy; here only who may pull: the router or this policy's mint and
            // increase. Never the position manager: its increaseLiquidity would fund any tokenId (#171).
            return spender == ROUTER || spender == address(this) ? VALIDATION_SUCCESS : VALIDATION_FAILED;
        }
        return VALIDATION_FAILED;
    }

    function _checkSwap(
        address account,
        address pool,
        Config memory c,
        PoolInfo memory p,
        ExactInputSingleParams memory s
    ) internal returns (uint256) {
        if (s.recipient != account || s.fee != p.fee || s.amountIn == 0) return VALIDATION_FAILED; // 0: LeftClaw L-7
        bool zeroForOne = s.tokenIn == p.token0 && s.tokenOut == p.token1;
        if (!zeroForOne && !(s.tokenIn == p.token1 && s.tokenOut == p.token0)) return VALIDATION_FAILED;
        (bool ok, int24 lo, int24 hi) = _range(c, pool, true);
        if (!ok || !_spotIn(pool, lo, hi)) return VALIDATION_FAILED;
        (uint256 minOut, uint160 limit) = _swapBounds(p, lo, hi, zeroForOne, s.amountIn);
        if (s.amountOutMinimum < minOut) return VALIDATION_FAILED;
        // A zero limit means "no limit" to the pool: refused. zeroForOne moves the price down: the limit is a floor.
        if (s.sqrtPriceLimitX96 == 0) return VALIDATION_FAILED;
        if (zeroForOne ? s.sqrtPriceLimitX96 < limit : s.sqrtPriceLimitX96 > limit) return VALIDATION_FAILED;
        // LeftClaw M-2: the pool reverts (SPL) unless the submitted limit is strictly past the spot in the swap's
        // direction. A spot pushed to between the limit and the range edge would pass the checks above, be charged,
        // and revert at execution; refused here before the charge instead.
        (uint160 spot,,,,,,) = IUniswapV3Pool(pool).slot0();
        if (zeroForOne ? s.sqrtPriceLimitX96 >= spot : s.sqrtPriceLimitX96 <= spot) return VALIDATION_FAILED;
        uint256 v = _value(c, p, lo, hi, zeroForOne ? s.amountIn : 0, zeroForOne ? 0 : s.amountIn);
        // Only the side the swap sells into. Into the budget token it is an exit.
        return _priced(account, pool, c, p, v, zeroForOne, !zeroForOne, zeroForOne == c.budgetIn1);
    }

    /// Mint and increase at validation: a non-empty range, and the desired amounts charged to the budget. Desired
    /// amounts are an upper bound of what the manager takes: the budget is charged conservatively. LeftClaw M-2 (review
    /// P2 on ecc1c14): what the manager would take at the validation spot must also meet the submitted minimums, or the
    /// manager's own slippage check reverts the execution after the charge; refused here first (the library rounds
    /// down where the pool rounds up, so this errs on refusing).
    function _checkProvide(
        address account,
        address pool,
        Config memory c,
        PoolInfo memory p,
        uint256 a0,
        uint256 a1,
        int24 lower,
        int24 upper,
        uint256 min0,
        uint256 min1
    ) internal returns (uint256) {
        (bool ok, int24 lo, int24 hi) = _range(c, pool, true);
        if (!ok || !_spotIn(pool, lo, hi)) return VALIDATION_FAILED;
        {
            (uint256 u0, uint256 u1) = DEPTH.taken(pool, lower, upper, a0, a1);
            if (u0 < min0 || u1 < min1) return VALIDATION_FAILED;
        }
        return _priced(account, pool, c, p, _value(c, p, lo, hi, a0, a1), true, true, false);
    }

    /// The limits of every priced call, all or none (#410):
    ///  - the operation: the value of this call plus that of every other priced call of the account in this pool at this
    ///    block timestamp is at most what moves the pool's live price DEPTH.impactTicks(bandTicks) ticks.
    ///  - the flow: the same over the last long TWAP window (`_moved`), against what moves it `bandTicks` ticks. An exit
    ///    is counted, never refused by it. Like the operation's, on the liquidity there is at validation.
    ///  - the budget: the 24 h bucket and the approval's total (`_charge`), as V3. Neither is compared with the depth.
    /// @param down, up: the direction(s) whose depth counts: token0 sold, token1 sold. Mint and increase take both.
    /// @param exit: a swap into the budget token.
    function _priced(
        address account,
        address pool,
        Config memory c,
        PoolInfo memory p,
        uint256 v,
        bool down,
        bool up,
        bool exit
    ) internal returns (uint256) {
        uint256 used = _opUsed(account, pool) + v;
        (uint256 op, uint256 flow) = _depth(c, pool, p, down, up, exit);
        if (used > op || _moved(account, pool, c.twapWindow) + v > flow || !_charge(account, pool, c, v)) {
            return VALIDATION_FAILED;
        }
        _record(account, pool, c.twapWindow, used, v);
        return VALIDATION_SUCCESS;
    }

    function _opUsed(address account, address pool) internal view returns (uint256) {
        OpSpend memory o = _opSpend[pool][account];
        return o.at == block.timestamp ? o.value : 0;
    }

    /// Value of the priced calls validated in the last `window` seconds. A part counts whole while its last call is that
    /// recent, so a call is never forgotten early and is remembered at most a sixth of the window longer.
    function _moved(address account, address pool, uint32 window) internal view returns (uint256 sum) {
        Part[FLOW_PARTS] storage f = _flow[pool][account];
        for (uint256 k; k < FLOW_PARTS; k++) {
            Part memory q = f[k];
            if (uint256(q.at) + window > block.timestamp) sum += q.value;
        }
    }

    /// `used`: the sum of this timestamp, this call in it. `v`: this call. `_charge` holds each under a uint128, and a part
    /// adds up at most a sixth of 65,534 s of them: uint192 cannot overflow.
    /// A part of an earlier round of the seven is at least six sixths old, so it is stale and starts again; one that is
    /// not (the window changed in a renewal) is added to instead.
    function _record(address account, address pool, uint32 window, uint256 used, uint256 v) internal {
        _opSpend[pool][account] = OpSpend({at: uint64(block.timestamp), value: uint192(used)});
        Part storage q = _flow[pool][account][block.timestamp / ((uint256(window) + 5) / 6) % FLOW_PARTS];
        if (uint256(q.at) + window > block.timestamp) v += q.value;
        (q.at, q.value) = (uint64(block.timestamp), uint192(v));
    }

    function _depth(Config memory c, address pool, PoolInfo memory p, bool down, bool up, bool exit)
        internal
        view
        returns (uint256 op, uint256 flow)
    {
        return DEPTH.depth(
            pool, p.token0, p.token1, c.bandTicks, c.twapShortWindow, c.twapWindow, c.budgetIn1, down, up, exit
        );
    }

    // ---------------------------------------------------------------- execution: the only session mint path

    /**
     * @notice Called BY THE ACCOUNT (msg.sender) inside a session batch, after approving this contract for at most the
     * desired amounts. Pulls them, mints with the account as recipient, returns everything the manager did not take,
     * admits the new tokenId. Refuses when the pool's spot price is outside the range [lo, hi], or the oracle check
     * fails, right before the manager's call.
     */
    function mint(MintParams calldata m)
        external
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        address account = msg.sender;
        if (m.recipient != account) revert WrongRecipient();
        address pool = FACTORY.getPool(m.token0, m.token1, m.fee);
        Config memory c = _config[account][pool];
        if (pool == address(0) || c.twapWindow == 0 || c.generation != generationOf[account]) {
            revert NoConfig(account, pool);
        }
        if (isPaused(account)) revert AccountPaused(account);
        (uint256 b0, uint256 b1) = _fund(account, m.token0, m.token1, m.amount0Desired, m.amount1Desired);
        // T6 I-7: checked right before the manager's call, after every token callback of the pulls/approvals.
        _requireSpotInRange(c, pool);
        (tokenId, liquidity, amount0, amount1) = NPM.mint(m);
        _settle(account, m.token0, m.token1, b0, b1);

        admittedPool[account][tokenId] = pool;
        emit Admitted(account, pool, tokenId);
        _locked = 1;
    }

    /**
     * @notice Called BY THE ACCOUNT (msg.sender) inside a session batch, after approving this contract for at most the
     * desired amounts (#171). Adds liquidity to a position admitted for the account that the account still owns, under
     * the account's current config of that position's pool, with the same checks as `mint`: not paused, and the pool's
     * spot price inside the range [lo, hi] right before the manager's call. Returns everything the manager did not
     * take. Admission does not change.
     */
    function increase(IncreaseLiquidityParams calldata n)
        external
        returns (uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        address account = msg.sender;
        address pool = admittedPool[account][n.tokenId];
        if (pool == address(0) || !_isAdmitted(account, pool, n.tokenId)) revert NotAdmitted(n.tokenId);
        Config memory c = _config[account][pool];
        if (c.twapWindow == 0 || c.generation != generationOf[account]) revert NoConfig(account, pool);
        if (isPaused(account)) revert AccountPaused(account);
        PoolInfo memory p = _pool[pool];
        (uint256 b0, uint256 b1) = _fund(account, p.token0, p.token1, n.amount0Desired, n.amount1Desired);
        // As in mint (T6 I-7): checked right before the manager's call, after every token callback.
        _requireSpotInRange(c, pool);
        (liquidity, amount0, amount1) = NPM.increaseLiquidity(n);
        _settle(account, p.token0, p.token1, b0, b1);
        _locked = 1;
    }

    /// Mint and increase, before the manager's call: this contract's balances (for the refund), then the pull of the
    /// desired amounts from the account and the manager's approval for exactly them. The caller checks the spot after
    /// this (T6 I-7).
    function _fund(address account, address t0, address t1, uint256 a0, uint256 a1)
        internal
        returns (uint256 b0, uint256 b1)
    {
        b0 = IERC20Min(t0).balanceOf(address(this));
        b1 = IERC20Min(t1).balanceOf(address(this));
        _pull(t0, account, a0);
        _pull(t1, account, a1);
        _approve(t0, address(NPM), a0);
        _approve(t1, address(NPM), a1);
    }

    /// Mint and increase, after the manager's call: approvals back to 0, and everything the manager did not take back
    /// to the account. T6 I-5: from the balance delta, so WETH the manager funded from its own ETH comes back too.
    function _settle(address account, address t0, address t1, uint256 b0, uint256 b1) internal {
        _approve(t0, address(NPM), 0);
        _approve(t1, address(NPM), 0);
        uint256 r0 = IERC20Min(t0).balanceOf(address(this)) - b0;
        uint256 r1 = IERC20Min(t1).balanceOf(address(this)) - b1;
        if (r0 != 0) _push(t0, account, r0);
        if (r1 != 0) _push(t1, account, r1);
    }

    // ---------------------------------------------------------------- guardian: revoke-only

    /// Refuses every session action of `account` (checkAction, `mint`, `increase`) until `unpause` or until the owner
    /// renews (a higher generation). The owner's own path (the passkey, Stop, withdrawals) is not behind this policy.
    function pause(address account) external {
        if (msg.sender != GUARDIAN || GUARDIAN == address(0)) revert OnlyGuardian();
        uint64 g = generationOf[account];
        pausedAt[account] = g + 1;
        emit Paused(account, g);
    }

    /// Restores the same owner-signed envelope; it never widens it.
    function unpause(address account) external {
        if (msg.sender != GUARDIAN || GUARDIAN == address(0)) revert OnlyGuardian();
        pausedAt[account] = 0;
        emit Unpaused(account);
    }

    function isPaused(address account) public view returns (bool) {
        uint64 p = pausedAt[account];
        return p != 0 && p == generationOf[account] + 1;
    }

    // ---------------------------------------------------------------- views the engine and precheck use

    /// The price range [lo, hi] (ticks) every priced action of `account` in `pool` must stay in now. Reverts
    /// `RangeEmpty` when the two TWAPs are about 2 x band apart, or the range misses the anchor.
    function priceRange(address account, address pool) external view returns (int24 lo, int24 hi) {
        (lo, hi) = _rangeOrRevert(_current(account, pool), pool, true);
    }

    /// Smallest `amountOutMinimum` and the farthest `sqrtPriceLimitX96` the policy accepts for this swap now.
    function swapBounds(address account, address pool, address tokenIn, uint256 amountIn)
        external
        view
        returns (uint256 minOut, uint160 sqrtPriceLimitX96)
    {
        (int24 lo, int24 hi) = this.priceRange(account, pool);
        PoolInfo memory p = _pool[pool];
        return _swapBounds(p, lo, hi, tokenIn == p.token0, amountIn);
    }

    /// Smallest amount0Min / amount1Min the policy accepts for decreasing `liquidity` of `tokenId` now.
    function decreaseMins(address account, address pool, uint256 tokenId, uint128 liquidity)
        external
        view
        returns (uint256, uint256)
    {
        if (!_isAdmitted(account, pool, tokenId)) revert NotAdmitted(tokenId);
        (int24 lo, int24 hi) = _rangeOrRevert(_current(account, pool), pool, false); // M-6, as checkAction's decrease
        return _decreaseMins(lo, hi, tokenId, liquidity);
    }

    function configOf(address account, address pool) external view returns (Config memory) {
        return _config[account][pool];
    }

    function spendOf(address account, address pool) external view returns (Spend memory) {
        return _spend[account][pool];
    }

    /// What one more charge may take now: (bucket room, approval room), in budget units.
    function budgetLeft(address account, address pool) public view returns (uint256 window, uint256 total) {
        Config memory c = _config[account][pool];
        (uint256 debt, uint256 spent) = _bucket(_spend[account][pool], c);
        window = _less(c.perWindow, debt);
        total = _less(c.total, spent);
    }

    /// The largest value (budget units, as `_value` counts it: at the edge of the range that values it highest) one more
    /// priced call may have now: `down` for a swap of token0, `up` for one of token1, `provide` for a mint or increase.
    /// Every limit of `checkAction` is in it: the operation, the flow, the 24 h budget and the total. 0 whenever it would
    /// refuse any size: no current config, a pause, the oracle's history missing, an empty range, the spot outside it.
    /// `opRoomOrRevert` is the same with the reason.
    function opRoom(address account, address pool) external view returns (uint256 down, uint256 up, uint256 provide) {
        try this.opRoomOrRevert(account, pool) returns (uint256 d, uint256 u, uint256 m) {
            return (d, u, m);
        } catch {}
    }

    function opRoomOrRevert(address account, address pool)
        external
        view
        returns (uint256 down, uint256 up, uint256 provide)
    {
        Config memory c = _current(account, pool);
        if (isPaused(account)) revert AccountPaused(account);
        (int24 lo, int24 hi) = _requireSpotInRange(c, pool);
        (uint160 spot,,,,,,) = IUniswapV3Pool(pool).slot0();
        // A swap from the edge it sells towards has no price limit left to give (`_checkSwap`, M-2).
        if (spot > TickMath.getSqrtRatioAtTick(lo)) down = _room(account, pool, c, true, false, c.budgetIn1);
        if (spot < TickMath.getSqrtRatioAtTick(hi)) up = _room(account, pool, c, false, true, !c.budgetIn1);
        provide = _room(account, pool, c, true, true, false);
    }

    function _room(address account, address pool, Config memory c, bool down, bool up, bool exit)
        internal
        view
        returns (uint256 r)
    {
        (uint256 op, uint256 flow) = _depth(c, pool, _pool[pool], down, up, exit);
        r = _less(op, _opUsed(account, pool));
        flow = _less(flow, _moved(account, pool, c.twapWindow));
        if (flow < r) r = flow;
        (uint256 window, uint256 total) = budgetLeft(account, pool);
        if (window < r) r = window;
        if (total < r) r = total;
    }

    function _less(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : 0;
    }

    // ---------------------------------------------------------------- internals: price

    /// Two TWAPs from one `observe([long, short, 0])`, floor-rounded like `OracleLibrary.consult`. Same-block swaps
    /// cannot move either (observations are written per block).
    function _oracle(Config memory c, address pool) internal view returns (int24 tl, int24 ts) {
        uint32[] memory ago = new uint32[](3);
        ago[0] = c.twapWindow;
        ago[1] = c.twapShortWindow;
        (int56[] memory tc,) = IUniswapV3Pool(pool).observe(ago);
        tl = _meanTick(tc[2] - tc[0], c.twapWindow);
        ts = _meanTick(tc[2] - tc[1], c.twapShortWindow);
    }

    /// lo = max(long, short) - band + 1, hi = min(long, short) + band. The +1: both means are floored, so the true
    /// mean of the higher one can be up to one tick above it (T6 L-7). Then clipped to the anchor, if any and if
    /// `anchored` (every action but decrease: LeftClaw M-6, a depeg must not lock the position). `ok` is false when
    /// the result is empty: the TWAPs disagree by about 2 x band or more (a fast move, or a recent push: one block held
    /// D ticks away moves the short TWAP D/150 and the long D/900), or the price left the anchor.
    function _range(Config memory c, address pool, bool anchored) internal view returns (bool ok, int24 lo, int24 hi) {
        (int24 tl, int24 ts) = _oracle(c, pool);
        int24 top = tl > ts ? tl : ts;
        int24 bottom = tl > ts ? ts : tl;
        int256 l = int256(top) - int256(uint256(c.bandTicks)) + 1;
        int256 h = int256(bottom) + int256(uint256(c.bandTicks));
        if (anchored && c.anchorBand != 0) {
            int256 al = int256(c.anchorTick) - int256(uint256(c.anchorBand));
            int256 ah = int256(c.anchorTick) + int256(uint256(c.anchorBand));
            if (l < al) l = al;
            if (h > ah) h = ah;
        }
        lo = _clamp(l);
        hi = _clamp(h);
        ok = lo <= hi;
    }

    function _swapBounds(PoolInfo memory p, int24 lo, int24 hi, bool zeroForOne, uint256 amountIn)
        internal
        pure
        returns (uint256 minOut, uint160 limit)
    {
        // Worst acceptable price: the range edge against the swapper.
        int24 worst = zeroForOne ? lo : hi;
        (address tokenIn, address tokenOut) = zeroForOne ? (p.token0, p.token1) : (p.token1, p.token0);
        uint256 quote = OracleLibrary.getQuoteAtTick(worst, _u128(amountIn), tokenIn, tokenOut);
        minOut = (quote * (1e6 - p.fee)) / 1e6;
        if (minOut == 0) minOut = 1; // a sale never gives its input for nothing
        limit = TickMath.getSqrtRatioAtTick(worst);
    }

    /// Mins at the range edges: token0 is smallest at the top edge, token1 at the bottom edge. Any spot inside the
    /// range returns at least these; a spot outside it fails the manager's own slippage check.
    function _decreaseMins(int24 lo, int24 hi, uint256 tokenId, uint128 liquidity)
        internal
        view
        returns (uint256 min0, uint256 min1)
    {
        (int24 lower, int24 upper) = _ticksOf(tokenId);
        uint160 sa = TickMath.getSqrtRatioAtTick(lower);
        uint160 sb = TickMath.getSqrtRatioAtTick(upper);
        (min0,) = LiquidityAmounts.getAmountsForLiquidity(TickMath.getSqrtRatioAtTick(hi), sa, sb, liquidity);
        (, min1) = LiquidityAmounts.getAmountsForLiquidity(TickMath.getSqrtRatioAtTick(lo), sa, sb, liquidity);
    }

    function _rangeOrRevert(Config memory c, address pool, bool anchored) internal view returns (int24 lo, int24 hi) {
        bool ok;
        (ok, lo, hi) = _range(c, pool, anchored);
        if (!ok) {
            (int24 tl, int24 ts) = _oracle(c, pool);
            revert RangeEmpty(tl, ts);
        }
    }

    function _requireSpotInRange(Config memory c, address pool) internal view returns (int24 lo, int24 hi) {
        (lo, hi) = _rangeOrRevert(c, pool, true);
        if (!_spotIn(pool, lo, hi)) {
            (uint160 sqrtPriceX96,,,,,,) = IUniswapV3Pool(pool).slot0();
            revert SpotOutsideRange(sqrtPriceX96, lo, hi);
        }
    }

    /// The pool's spot inside [lo, hi], compared as sqrt prices, not floored ticks (T6 L-7). Also at validation
    /// (LeftClaw M-2): a third party who pushed the spot out before the bundle lands makes the action fail before the
    /// budget is charged, instead of charging it for an execution that `mint`/`increase` or the router would refuse.
    function _spotIn(address pool, int24 lo, int24 hi) internal view returns (bool) {
        (uint160 sqrtPriceX96,,,,,,) = IUniswapV3Pool(pool).slot0();
        return sqrtPriceX96 >= TickMath.getSqrtRatioAtTick(lo) && sqrtPriceX96 <= TickMath.getSqrtRatioAtTick(hi);
    }

    // ---------------------------------------------------------------- internals: budget

    /// Value of (a0, a1) in the budget unit, the other token converted at the range edge that values it highest:
    /// token1 -> token0 at lo (lowest price of token0 in token1), token0 -> token1 at hi. T6 M-2. The quote is floored,
    /// so it counts one unit more: any sale, however small, is charged.
    function _value(Config memory c, PoolInfo memory p, int24 lo, int24 hi, uint256 a0, uint256 a1)
        internal
        pure
        returns (uint256)
    {
        if (c.budgetIn1) {
            return a1 + (a0 == 0 ? 0 : OracleLibrary.getQuoteAtTick(hi, _u128(a0), p.token0, p.token1) + 1);
        }
        return a0 + (a1 == 0 ? 0 : OracleLibrary.getQuoteAtTick(lo, _u128(a1), p.token1, p.token0) + 1);
    }

    /// (debt now, spend of the current generation) after the refill since the last charge. T6 M-3, L-5.
    function _bucket(Spend memory s, Config memory c) internal view returns (uint256 debt, uint256 spent) {
        debt = s.debt;
        if (debt != 0 && block.timestamp > s.updatedAt) {
            uint256 refill = (uint256(c.perWindow) * (block.timestamp - s.updatedAt)) / c.budgetWindow;
            debt = refill >= debt ? 0 : debt - refill;
        }
        spent = s.generation == c.generation ? s.total : 0;
    }

    /// Charged at validation: a later revert of the execution does not refund it (conservative by design, T6 L-2).
    function _charge(address account, address pool, Config memory c, uint256 v) internal returns (bool) {
        Spend memory s = _spend[account][pool];
        (uint256 debt, uint256 spent) = _bucket(s, c);
        debt += v;
        spent += v;
        if (debt > c.perWindow || spent > c.total) return false;
        _spend[account][pool] = Spend({
            generation: c.generation,
            updatedAt: uint64(block.timestamp),
            in1: c.budgetIn1,
            debt: uint128(debt),
            total: uint128(spent)
        });
        return true;
    }

    // ---------------------------------------------------------------- internals: init, admission

    function _validate(Init memory i) internal pure {
        if (i.twapWindow < MIN_TWAP_WINDOW || i.twapWindow > MAX_TWAP_WINDOW) revert BadInit(1);
        if (i.twapShortWindow < MIN_SHORT_WINDOW || uint256(i.twapShortWindow) * MIN_WINDOW_RATIO > i.twapWindow) {
            revert BadInit(2); // LeftClaw M-1: also at least MIN_WINDOW_RATIO short windows in the long one
        }
        if (i.bandTicks < MIN_BAND || i.bandTicks > MAX_BAND) revert BadInit(3);
        if (i.generation > MAX_GENERATION) revert BadInit(4);
        if (i.anchorBand > MAX_BAND || i.anchorTick < TickMath.MIN_TICK || i.anchorTick > TickMath.MAX_TICK) {
            revert BadInit(5);
        }
        if (i.budgetWindow < MIN_BUDGET_WINDOW) revert BadInit(7);
        if (i.perWindow == 0 || i.total < i.perWindow) revert BadInit(8);
        if (i.admit.length > MAX_ADMIT) revert BadInit(10);
    }

    /// T6 L-4, at an enable outside setup: the pool must have been asked for more observations than the long window has
    /// seconds, or no priced call could ever pass. Deploy step: script/DeployV5.s.sol raises `observationCardinalityNext`
    /// before any enable. What the pool really holds is checked at every priced use but an exit (MamoruV5Depth).
    function _requireCardinality(address pool, uint32 twapWindow) internal view {
        (,,,, uint16 cardinalityNext,,) = IUniswapV3Pool(pool).slot0();
        if (cardinalityNext <= twapWindow) revert ObservationCardinalityTooLow(cardinalityNext, twapWindow);
    }

    function _initHash(Init memory i) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                i.pool,
                i.twapWindow,
                i.twapShortWindow,
                i.bandTicks,
                i.generation,
                i.anchorTick,
                i.anchorBand,
                i.budgetIn1,
                i.budgetWindow,
                i.perWindow,
                i.total
            )
        );
    }

    /// T6 M-4: a position the account owns in this pool, named in owner-signed enable data, becomes manageable.
    function _admitAtEnable(address account, address pool, PoolInfo memory p, uint256 tokenId) internal {
        if (admittedPool[account][tokenId] == REVOKED) return; // the owner revoked it: never again (M-4)
        if (NPM.ownerOf(tokenId) != account) revert NotAdmissible(tokenId);
        (,, address t0, address t1, uint24 fee,,,,,,,) = NPM.positions(tokenId);
        if (t0 != p.token0 || t1 != p.token1 || fee != p.fee) revert NotAdmissible(tokenId);
        if (admittedPool[account][tokenId] != pool) {
            admittedPool[account][tokenId] = pool;
            emit Admitted(account, pool, tokenId);
        }
    }

    function _isAdmitted(address account, address pool, uint256 tokenId) internal view returns (bool) {
        // ownerOf: an admitted position the owner later moved out of the Safe is not the session's any more.
        return pool != REVOKED && admittedPool[account][tokenId] == pool && NPM.ownerOf(tokenId) == account;
    }

    function _current(address account, address pool) internal view returns (Config memory c) {
        c = _config[account][pool];
        if (c.twapWindow == 0 || c.generation != generationOf[account]) revert NoConfig(account, pool);
    }

    function _ticksOf(uint256 tokenId) internal view returns (int24 lower, int24 upper) {
        (,,,,, lower, upper,,,,,) = NPM.positions(tokenId);
    }

    function _poolInfo(address pool) internal returns (PoolInfo memory p) {
        p = _pool[pool];
        if (p.token0 != address(0)) return p;
        IUniswapV3Pool v = IUniswapV3Pool(pool);
        p = PoolInfo({token0: v.token0(), token1: v.token1(), fee: v.fee()});
        if (FACTORY.getPool(p.token0, p.token1, p.fee) != pool) revert NotAFactoryPool(pool);
        _pool[pool] = p;
    }

    // ---------------------------------------------------------------- internals: tokens, math

    function _pull(address token, address from, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    function _push(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    function _approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(APPROVE, spender, amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    function _meanTick(int56 delta, uint32 window) internal pure returns (int24 t) {
        t = int24(delta / int56(uint56(window)));
        if (delta < 0 && (delta % int56(uint56(window)) != 0)) t--;
    }

    function _clamp(int256 t) internal pure returns (int24) {
        if (t > TickMath.MAX_TICK) return TickMath.MAX_TICK;
        if (t < TickMath.MIN_TICK) return TickMath.MIN_TICK;
        return int24(t);
    }

    function _u128(uint256 x) internal pure returns (uint128) {
        require(x <= type(uint128).max, "amount");
        return uint128(x);
    }
}
