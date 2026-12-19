// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Sys, Addrs} from "./Base.sol";

/// Community/Treasury allocation: 160,000,000 PSY at genesis (DAG_SPEC.md section 7.1). It is spent only by a Treasury
/// proposal through the Governor, and streams role pay through RoleElection. Role pay never comes from the volunteer
/// fund, which is on another chain.
///
/// Since protocol 10.2.0 (audit PSY-NA-2026-1218):
///   - one spend may take at most 1 % of the balance, and all spends together at most 2 % of the balance at the start
///     of each 30-day window, so even a captured vote cannot empty the Treasury (NA-19);
///   - role pay that a wallet refused is kept as owed role pay, which no spend can take (NA-04).
contract Treasury is Sys {
    uint256 public totalRolePay;
    uint256 public totalSpent;

    // ---- protocol 10.2.0: appended state, the storage above is unchanged
    uint256 public constant SPEND_MAX_BPS = 100; // 1 % of the balance per spend
    uint256 public constant WINDOW_MAX_BPS = 200; // 2 % of the balance at the window start per 30 days
    uint256 public constant WINDOW = 30 days;
    mapping(address => uint256) public rolePayOwed;
    uint256 public totalRolePayOwed;
    uint256 public windowStart;
    uint256 public windowCap;
    uint256 public windowSpent;

    error OnlyRoleElection();
    error Insufficient();
    error SpendTooLarge(uint256 max);
    error WindowExhausted(uint256 left, uint256 resetsAt);

    event Spent(address indexed to, uint256 amount, string memo);
    event RolePaid(address indexed to, uint256 amount);
    event Received(address indexed from, uint256 amount);

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    /// PSY the Treasury may spend or pay: its balance less the role pay it owes. (Role pay credited to Sys `owed` before
    /// 10.2.0 is not counted; none was on the chain when 10.2.0 was written.)
    function available() public view returns (uint256) {
        uint256 b = address(this).balance;
        return b > totalRolePayOwed ? b - totalRolePayOwed : 0;
    }

    function spend(address to, uint256 amount, string calldata memo) external onlyGovernor {
        uint256 avail = available();
        if (amount > avail) revert Insufficient();
        uint256 maxOne = avail * SPEND_MAX_BPS / 10_000;
        if (amount > maxOne) revert SpendTooLarge(maxOne);
        if (block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            windowCap = avail * WINDOW_MAX_BPS / 10_000;
            windowSpent = 0;
        }
        if (windowSpent + amount > windowCap) revert WindowExhausted(windowCap - windowSpent, windowStart + WINDOW);
        windowSpent += amount;
        totalSpent += amount;
        emit Spent(to, amount, memo);
        _send(to, amount);
    }

    function payRole(address to, uint256 amount) external whenActive {
        if (msg.sender != Addrs.ROLE_ELECTION) revert OnlyRoleElection();
        if (amount > available()) revert Insufficient();
        totalRolePay += amount;
        emit RolePaid(to, amount);
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount, gas: 50_000}("");
        if (!ok) {
            rolePayOwed[to] += amount;
            totalRolePayOwed += amount;
            emit Owed(to, amount);
        }
    }

    /// A role holder whose wallet refused its pay takes it here.
    function withdrawRolePay() external whenActive {
        uint256 a = rolePayOwed[msg.sender];
        rolePayOwed[msg.sender] = 0;
        totalRolePayOwed -= a;
        _send(msg.sender, a);
    }
}
