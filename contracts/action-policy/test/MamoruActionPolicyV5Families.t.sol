// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ConfigId} from "../src/MamoruActionPolicy.sol";
import {MamoruActionPolicyV3} from "../src/MamoruActionPolicyV3.sol";
import {MamoruActionPolicyV5} from "../src/MamoruActionPolicyV5.sol";
import {MamoruPauseGate} from "../src/MamoruPauseGate.sol";
import {MamoruActionPolicyV3UnitTest, GUARDIAN} from "./MamoruActionPolicyV3.t.sol";

/// The vault and bridge families, the pause and the constructor of V3's own unit suite.
contract MamoruActionPolicyV3UnitTestOnV5 is MamoruActionPolicyV3UnitTest {
    function _new(address[] memory vs, address messenger, address burnToken, uint32 domain)
        internal
        override
        returns (MamoruActionPolicyV3)
    {
        return MamoruActionPolicyV3(
            address(new MamoruActionPolicyV5(SS, NPM, ROUTER, FACTORY, GUARDIAN, vs, messenger, burnToken, domain))
        );
    }
}

/// otto/mamoru#213: the pause and unpause of V5's guardian reach a gate bound to V5, as they do with V3 (what a bridge-out
/// policy on V5 needs).
contract MamoruPauseGateOnV5Test is Test {
    function test_guardianPauseStopsTheGate() public {
        address ss = makeAddr("smartSession");
        address safe = makeAddr("safe");
        ConfigId id = ConfigId.wrap(bytes32(uint256(1)));
        MamoruActionPolicyV5 v5 = new MamoruActionPolicyV5(
            ss, address(1), address(2), address(3), GUARDIAN, new address[](0), address(0), address(0), 0
        );
        MamoruPauseGate gate = new MamoruPauseGate(ss, address(v5));
        vm.prank(ss);
        assertEq(gate.checkAction(id, safe, address(0xC0FFEE), 0, ""), 0, "not paused");
        vm.prank(GUARDIAN);
        v5.pause(safe);
        vm.prank(ss);
        assertEq(gate.checkAction(id, safe, address(0xC0FFEE), 0, ""), 1, "paused");
        vm.prank(GUARDIAN);
        v5.unpause(safe);
        vm.prank(ss);
        assertEq(gate.checkAction(id, safe, address(0xC0FFEE), 0, ""), 0, "unpaused");
    }
}
