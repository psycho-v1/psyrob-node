// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Fixture} from "./Fixture.sol";
import {Addrs, Sys} from "../src/Base.sol";
import {Governor} from "../src/Governor.sol";
import {Treasury} from "../src/Treasury.sol";
import {RoleElection} from "../src/RoleElection.sol";
import {FinalityCommittee} from "../src/FinalityCommittee.sol";
import {Attestation} from "../src/Attestation.sol";

/// Protocol 10.2.0: the contract findings of the December 2026 audit, each with the case that failed before.
abstract contract AuditHelpers is Fixture {
    function _one(address a) internal pure returns (address[] memory x) {
        x = new address[](1);
        x[0] = a;
    }

    function _zero() internal pure returns (uint256[] memory x) {
        x = new uint256[](1);
    }

    function _data(bytes memory d) internal pure returns (bytes[] memory x) {
        x = new bytes[](1);
        x[0] = d;
    }

    function _sig(uint256 key, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, d);
        return abi.encodePacked(r, s, v);
    }
}

/// Bootstrap mode (the live network until the first election).
contract Audit2026BootstrapTest is AuditHelpers {
    /// NA-20: before Normal mode no token vote may decide an NGO attestation.
    function test_NA20_noAttestationVoteBeforeNormalMode() public {
        voter("other", 80_151 ether); // what was locked on 18 December 2026
        address big = voter("big", 80_200 ether);
        assertEq(modeC.mode(), 0);
        bytes memory decide = abi.encodeCall(Attestation.governorDecide, (makeAddr("someNgo"), true));
        vm.prank(big);
        vm.expectRevert(Governor.ModeForbids.selector);
        gov.propose(0, _one(address(att)), _zero(), _data(decide), "reject a challenged NGO");
        bytes memory revoke = abi.encodeCall(Attestation.revoke, (makeAddr("someNgo"), bytes32(0)));
        vm.prank(big);
        vm.expectRevert(Governor.ModeForbids.selector);
        gov.propose(0, _one(address(att)), _zero(), _data(revoke), "revoke");
        // other Ordinary proposals are still allowed
        vm.prank(big);
        gov.propose(0, _one(address(mr)), _zero(), _data(""), "something else");
    }

    /// NA-03: the books balance after any sequence of notifies: claimable + undistributed never exceeds the PSY held.
    function test_NA03_ngoRewardsNeverPromiseMoreThanTheyHold() public {
        address[3] memory ngos = [makeAddr("n0"), makeAddr("n1"), makeAddr("n2")];
        vm.mockCall(Addrs.NGO_ELECTION, abi.encodeWithSignature("currentTerm()"), abi.encode(uint256(0)));
        vm.mockCall(Addrs.NGO_ELECTION, abi.encodeWithSignature("electedCount()"), abi.encode(uint256(3)));
        for (uint256 i; i < 3; ++i) {
            vm.mockCall(Addrs.NGO_ELECTION, abi.encodeWithSignature("isElectedIn(uint256,address)", uint256(0), ngos[i]), abi.encode(true));
        }
        uint256[6] memory amounts = [uint256(1), 2, 1, 5, 7, 1];
        for (uint256 k; k < amounts.length; ++k) {
            vm.deal(address(rewards), address(rewards).balance + amounts[k]);
            vm.prank(Addrs.SYSTEM);
            rewards.notify(amounts[k]);
            uint256 promised = rewards.undistributed();
            for (uint256 i; i < 3; ++i) promised += rewards.claimable(0, ngos[i]);
            assertLe(promised, address(rewards).balance, "promised more than held");
        }
        // every NGO can claim what it is shown, in any order
        for (uint256 i; i < 3; ++i) {
            if (rewards.claimable(0, ngos[2 - i]) == 0) continue;
            vm.prank(ngos[2 - i]);
            rewards.claim(0);
        }
    }

    /// NA-04: role pay a wallet refused is kept apart; a spend cannot take it.
    function test_NA04_owedRolePayIsNotSpendable() public {
        address refuser = address(new Refuser());
        vm.deal(Addrs.TREASURY, 1_000 ether);
        vm.prank(Addrs.ROLE_ELECTION);
        treasury.payRole(refuser, 600 ether);
        assertEq(treasury.rolePayOwed(refuser), 600 ether);
        assertEq(treasury.available(), 400 ether);
        vm.prank(Addrs.GOVERNOR);
        vm.expectRevert(Treasury.Insufficient.selector);
        treasury.spend(makeAddr("to"), 500 ether, "more than is free");
        vm.prank(Addrs.ROLE_ELECTION);
        vm.expectRevert(Treasury.Insufficient.selector);
        treasury.payRole(makeAddr("other"), 500 ether);
        // the holder takes it with a wallet call that can spend more gas
        Refuser(payable(refuser)).take(treasury);
        assertEq(refuser.balance, 600 ether);
        assertEq(treasury.totalRolePayOwed(), 0);
    }

    /// NA-19: at most 1 % of the Treasury per spend and 2 % per 30 days.
    function test_NA19_treasurySpendLimits() public {
        uint256 b = address(treasury).balance; // 160,000,000 PSY
        address to = makeAddr("to");
        vm.startPrank(Addrs.GOVERNOR);
        vm.expectRevert(abi.encodeWithSelector(Treasury.SpendTooLarge.selector, b / 100));
        treasury.spend(to, b, "everything");
        treasury.spend(to, b / 100, "1 %");
        uint256 second = address(treasury).balance / 100;
        treasury.spend(to, second, "1 % again");
        uint256 left = b * 2 / 100 - b / 100 - second;
        vm.expectRevert(abi.encodeWithSelector(Treasury.WindowExhausted.selector, left, block.timestamp + 30 days));
        treasury.spend(to, left + 1, "over 2 % in 30 days");
        vm.stopPrank();
        skipTime(30 days);
        vm.prank(Addrs.GOVERNOR);
        treasury.spend(to, address(treasury).balance / 100, "next window");
        assertEq(to.balance, b / 100 + second + (b - b / 100 - second) / 100);
    }
}

contract Refuser {
    receive() external payable {
        // needs more than the 50,000 gas stipend, like many multisig wallets
        for (uint256 i; i < 2_000; ++i) {
            assembly {
                sstore(add(i, 100), i)
            }
        }
    }

    function take(Treasury t) external {
        t.withdrawRolePay();
    }
}

/// Normal mode (60 elected NGOs).
contract Audit2026NormalTest is AuditHelpers {
    address[] ngos;

    function setUp() public override {
        super.setUp();
        ngos = electFirst(60);
        assertEq(modeC.mode(), 1);
    }

    function _spendProposal(address proposer, uint256 amount) internal returns (uint256 id) {
        bytes memory d = abi.encodeCall(Treasury.spend, (proposer, amount, "take it"));
        vm.prank(proposer);
        id = gov.propose(1, _one(address(treasury)), _zero(), _data(d), "spend");
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// NA-19: 1 % of the locked PSY split over 100 wallets no longer passes a Treasury proposal.
    function test_NA19_hundredWalletsCannotPassATreasurySpend() public {
        voter("holder", 10_000_000 ether); // locked, does not vote
        address proposer = voter("proposer", 60_000 ether); // the 0.5 % threshold; does not vote
        address[] memory w = new address[](100);
        for (uint256 i; i < 100; ++i) w[i] = voter(string(abi.encodePacked("w", vm.toString(i))), 1_100 ether); // together just over 1 % of the locked PSY
        uint256 id = _spendProposal(proposer, 1_000_000 ether);
        for (uint256 i; i < 100; ++i) {
            vm.prank(w[i]);
            gov.vote(id, 1);
        }
        assertEq(gov.lockedYesVoters(id), 100);
        assertFalse(gov.passes(id), "100 wallets of one holder passed a spend");
    }

    /// NA-16: a passed proposal expires 30 days after its timelock, and a majority of the elected NGOs can cancel it.
    function test_NA16_passedProposalsExpireAndCanBeCancelled() public {
        address whale = voter("whale", 1_000_000 ether);
        uint256 a = _spendProposal(whale, 1_000 ether);
        uint256 b = _spendProposal(whale, 1_000 ether);
        vm.startPrank(whale);
        gov.vote(a, 1);
        gov.vote(b, 1);
        vm.stopPrank();
        skipTime(5 days);
        gov.decide(a);
        gov.decide(b);
        // a: cancelled by 31 of the 60 elected NGOs during the timelock
        for (uint256 i; i < 30; ++i) {
            vm.prank(ngos[i]);
            gov.veto(a);
        }
        assertEq(gov.getProposal(a).state, 2);
        vm.prank(ngos[30]);
        gov.veto(a);
        assertEq(gov.getProposal(a).state, 4);
        vm.prank(makeAddr("notAnNgo"));
        vm.expectRevert(Governor.NotQueued.selector);
        gov.veto(a);
        skipTime(2 days);
        vm.expectRevert(Governor.NotQueued.selector);
        gov.execute(a);
        // b: not executed within 30 days after its timelock
        uint256 eta = gov.getProposal(b).eta;
        warpTo(eta + 30 days + 1);
        vm.expectRevert(abi.encodeWithSelector(Governor.Expired.selector, eta + 30 days));
        gov.execute(b);
    }

    /// NA-20: in Normal mode an attestation decision still needs the higher floor and has no voter-count path.
    function test_NA20_attestationVoteHasNoVoterCountPath() public {
        voter("holder", 10_000_000 ether);
        address[] memory w = new address[](100);
        for (uint256 i; i < 100; ++i) w[i] = voter(string(abi.encodePacked("a", vm.toString(i))), 1_100 ether); // together just over 1 % of the locked PSY
        address proposer = voter("proposer", 60_000 ether);
        bytes memory d = abi.encodeCall(Attestation.governorDecide, (makeAddr("someNgo"), true));
        vm.prank(proposer);
        uint256 id = gov.propose(0, _one(address(att)), _zero(), _data(d), "decide");
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 i; i < 100; ++i) {
            vm.prank(w[i]);
            gov.vote(id, 1);
        }
        assertFalse(gov.passes(id));
    }

    /// NA-28: a new pay rate applies from when it is set; pay already earned is settled at the old rate. A DAO vote can
    /// remove a role holder.
    function test_NA28_rateChangeDoesNotRepricePastPayAndHoldersCanBeRemoved() public {
        uint256 id = roles.open(2);
        address alice = makeAddr("alice");
        vm.deal(alice, 1_000 ether);
        vm.prank(alice);
        roles.stand{value: 100 ether}(id);
        skipTime(14 days);
        for (uint256 i; i < 10; ++i) {
            vm.prank(ngos[i]);
            roles.vote(id, alice);
        }
        skipTime(14 days);
        advanceAll();
        assertTrue(roles.isRoleHolder(alice));
        uint256 rate = params.get("rolePayPer30Days");
        uint256 before = alice.balance;
        skipTime(60 days); // 2 x 30 days earned at the old rate
        vm.prank(Addrs.GOVERNOR);
        params.set("rolePayPer30Days", rate * 2);
        advanceAll(); // settles at the old rate
        assertEq(alice.balance - before, rate * 2, "past pay repriced");
        skipTime(30 days);
        roles.claimPay(2);
        assertEq(alice.balance - before, rate * 2 + rate * 2, "new rate from the change on");
        // removal by vote: paid up to now, term ends
        skipTime(15 days);
        vm.prank(Addrs.GOVERNOR);
        roles.removeHolder(2, keccak256("reason"));
        assertFalse(roles.isRoleHolder(alice));
        assertEq(alice.balance - before, rate * 4 + rate, "paid up to the removal");
        vm.prank(Addrs.GOVERNOR);
        vm.expectRevert(RoleElection.NoHolder.selector);
        roles.removeHolder(2, keccak256("again"));
    }

    // ---- committee (NA-13, NA-14) ----

    uint256[] minerKeys;
    address[] miners;

    function _committee() internal {
        for (uint256 i; i < 8; ++i) {
            vm.deal(ngos[i], 20_000 ether);
            vm.prank(ngos[i]);
            fc.bond{value: 10_000 ether}();
        }
        for (uint256 i; i < 20; ++i) {
            (address a, uint256 k) = makeAddrAndKey(string(abi.encodePacked("cm", vm.toString(i))));
            mine(a, 50);
            vm.prank(a);
            mr.register(bytes32(0));
            vm.deal(a, 30_000 ether);
            vm.prank(a);
            fc.bond{value: 10_000 ether}();
            miners.push(a);
            minerKeys.push(k);
        }
        skipTime(7 days);
        sealCommittee();
    }

    function _report(uint256 e, uint256 key, uint256 number) internal {
        _report(e, key, number, makeAddr("reporter"));
    }

    function _report(uint256 e, uint256 key, uint256 number, address reporter) internal {
        _report(e, key, number, reporter, bytes4(0));
    }

    function _report(uint256 e, uint256 key, uint256 number, address reporter, bytes4 expectErr) internal {
        bytes memory sa = _sig(key, fc.checkpointDigest(number, bytes32(uint256(1)), bytes32(uint256(5))));
        bytes memory sb = _sig(key, fc.checkpointDigest(number, bytes32(uint256(2)), bytes32(uint256(5))));
        if (expectErr != bytes4(0)) vm.expectRevert(expectErr);
        vm.prank(reporter);
        fc.reportEquivocation(e, number, bytes32(uint256(1)), bytes32(uint256(5)), sa, bytes32(uint256(2)), bytes32(uint256(5)), sb);
    }

    /// NA-13: one offence is punished once, and reporting oneself under an older epoch keeps no seat.
    function test_NA13_evidenceIsUsedOnceAndCostsTheCurrentSeat() public {
        _committee();
        uint256 e1 = fc.currentEpoch();
        skipTime(7 days);
        sealCommittee();
        uint256 e2 = fc.currentEpoch();
        assertGt(e2, e1);
        // a member (key known) seated in both committees
        uint256 idx = type(uint256).max;
        for (uint256 i; i < miners.length; ++i) {
            if (fc.seatOf(e1, miners[i]) != 0 && fc.seatOf(e2, miners[i]) != 0) { idx = i; break; }
        }
        assertTrue(idx != type(uint256).max, "no member in both epochs");
        address who = miners[idx];
        // it double-signs now and reports itself under the older epoch
        _report(e1, minerKeys[idx], 7, who);
        assertTrue(fc.slashed(e1, who));
        assertTrue(fc.slashed(e2, who), "kept its current seat");
        // the same evidence cannot be used again
        _report(e2, minerKeys[idx], 7, makeAddr("reporter"), FinalityCommittee.AlreadySlashed.selector);
    }

    /// NA-13: the same evidence cannot cost a second bond in a later epoch.
    function test_NA13_sameEvidenceCannotBeReusedLater() public {
        _committee();
        uint256 e1 = fc.currentEpoch();
        skipTime(7 days);
        sealCommittee();
        uint256 e2 = fc.currentEpoch();
        uint256 idx = type(uint256).max;
        for (uint256 i; i < miners.length; ++i) {
            if (fc.seatOf(e1, miners[i]) != 0 && fc.seatOf(e2, miners[i]) != 0) { idx = i; break; }
        }
        assertTrue(idx != type(uint256).max);
        address who = miners[idx];
        _report(e2, minerKeys[idx], 9); // reported in the current epoch
        vm.deal(who, 20_000 ether);
        vm.prank(who);
        fc.bond{value: 10_000 ether}(); // bonded again
        // the old evidence under another epoch
        _report(e1, minerKeys[idx], 9, makeAddr("reporter"), FinalityCommittee.AlreadySlashed.selector);
    }

    /// NA-14: candidates slashed between the freeze and the seal get no seat.
    function test_NA14_slashedAfterFreezeGetsNoSeat() public {
        _committee();
        uint256 e1 = fc.currentEpoch();
        skipTime(7 days);
        advanceAll(); // freeze the next committee
        uint256 slashedCount;
        for (uint256 i; i < miners.length; ++i) {
            if (fc.seatOf(e1, miners[i]) == 0) continue;
            _report(e1, minerKeys[i], 100 + i);
            ++slashedCount;
        }
        assertGt(slashedCount, 5);
        sealCommittee();
        uint256 e2 = fc.currentEpoch();
        for (uint256 i; i < miners.length; ++i) {
            if (fc.slashed(e1, miners[i])) assertEq(fc.seatOf(e2, miners[i]), 0, "slashed candidate seated");
        }
    }

    /// NA-31: the two contracts whose storage the node reads report their layout.
    function test_NA31_layoutVersions() public view {
        assertEq(pauser.layoutVersion(), 1);
        assertEq(upgrades.layoutVersion(), 1);
    }
}
