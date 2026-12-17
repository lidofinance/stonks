// SPDX-FileCopyrightText: 2026 Lido <info@lido.fi>
// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.23;

import {AccessControlEnumerable} from "@openzeppelin/contracts/access/AccessControlEnumerable.sol";
import {RevenueSource} from "./RevenueSource.sol";

/**
 * @title ReportedRevenueSource
 * @notice Counts revenue that never reaches the treasury onchain. Revenue is reported per
 *         revenue line and period, within an allowance the admin grants until a deadline.
 * @dev    Revenue counts from the report that books it. `BuybackAllocator` baselines a source's
 *         cumulative when the source is registered, so a report that lands before the registering
 *         vote never funds the budget, and a first report from a past `initialPeriodStart` lands
 *         as surplus at report time. Register the source, grant `REPORTER_ROLE` and grant the
 *         allowances in one vote. Revoke `REPORTER_ROLE` in the vote that removes the source
 *         from the allocator, revenue reported after the removal is not counted.
 */
contract ReportedRevenueSource is RevenueSource, AccessControlEnumerable {
    /*//////////////////////////////////////////////////////////////
                               CONSTANTS
    //////////////////////////////////////////////////////////////*/

    /// @notice Gates `reportRevenue`.
    bytes32 public constant REPORTER_ROLE = keccak256("Buybacks.ReportedRevenueSource.REPORTER_ROLE");

    /*//////////////////////////////////////////////////////////////
                                STRUCTS
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Reporting state of a revenue line. The allowance, its deadline and the cursor
     *         share the slot a report reads and writes.
     * @param  lineId                Revenue line ID.
     * @param  allowanceUSD          Revenue the line may still book until `allowanceExpiresAt`.
     * @param  allowanceExpiresAt    Last block timestamp a report of the line lands at.
     * @param  lastReportedPeriodEnd Start of the next report.
     * @param  cumulativeRevenueUSD  Revenue reported for the line so far.
     */
    struct RevenueLine {
        bytes32 lineId;
        uint128 allowanceUSD;
        uint64 allowanceExpiresAt;
        uint64 lastReportedPeriodEnd;
        uint128 cumulativeRevenueUSD;
    }

    /// @notice Constructor input for a revenue line.
    struct InitialRevenueLine {
        bytes32 lineId;
        uint64 initialPeriodStart;
    }

    /*//////////////////////////////////////////////////////////////
                           STORAGE VARIABLES
    //////////////////////////////////////////////////////////////*/

    /// @notice State per revenue line. IDs are names as bytes32 strings, e.g. "LIDO_EARN".
    mapping(bytes32 lineId => RevenueLine) public revenueLines;

    /// @notice Revenue line IDs in the order they were added.
    bytes32[] private _revenueLineIds;

    /*//////////////////////////////////////////////////////////////
                                EVENTS
    //////////////////////////////////////////////////////////////*/

    event RevenueLineAdded(bytes32 indexed lineId, uint64 initialPeriodStart);
    event RevenueReported(
        bytes32 indexed lineId,
        uint64 periodStart,
        uint64 periodEnd,
        uint128 revenueUSD
    );
    event RevenueAllowanceSet(
        bytes32 indexed lineId,
        uint128 allowanceUSD,
        uint64 allowanceExpiresAt
    );

    /*//////////////////////////////////////////////////////////////
                                ERRORS
    //////////////////////////////////////////////////////////////*/

    error InvalidAdminAddress();
    error InvalidRevenueLineId();
    error InvalidInitialPeriodStart(uint64 initialPeriodStart);
    error RevenueLineAlreadyExists(bytes32 lineId);
    error UnknownRevenueLine(bytes32 lineId);
    error PeriodStartMismatch(uint64 periodStart, uint64 lastReportedPeriodEnd);
    error PeriodEndNotAfterPeriodStart(uint64 periodEnd, uint64 periodStart);
    error PeriodEndInFuture(uint64 periodEnd);
    error InvalidAllowanceExpiresAt(uint64 allowanceExpiresAt);
    error NoAllowance(bytes32 lineId);
    error AllowanceExpired(uint64 allowanceExpiresAt);
    error RevenueExceedsAllowance(uint128 revenueUSD, uint128 allowanceUSD);

    /*//////////////////////////////////////////////////////////////
                              CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    /**
     * @param  admin_               Address granted `DEFAULT_ADMIN_ROLE`.
     * @param  initialRevenueLines_ Revenue lines to add, checked as in `addRevenueLine`.
     */
    constructor(address admin_, InitialRevenueLine[] memory initialRevenueLines_) {
        if (admin_ == address(0)) {
            revert InvalidAdminAddress();
        }

        _grantRole(DEFAULT_ADMIN_ROLE, admin_);

        for (uint256 i; i < initialRevenueLines_.length; ++i) {
            InitialRevenueLine memory initialRevenueLine = initialRevenueLines_[i];
            _addRevenueLine(initialRevenueLine.lineId, initialRevenueLine.initialPeriodStart);
        }
    }

    /*//////////////////////////////////////////////////////////////
                           EXTERNAL FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Adds a revenue line without an allowance, so it reports nothing until
     *         `setRevenueAllowance` grants one. Its first report may cover time before it was
     *         added. Lines cannot be removed. Lines are the only separation of revenue, so two
     *         lines fed by one stream count it twice.
     * @param  lineId_             New revenue line.
     * @param  initialPeriodStart_ Start of the first period, at or before the block timestamp.
     */
    function addRevenueLine(
        bytes32 lineId_,
        uint64 initialPeriodStart_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _addRevenueLine(lineId_, initialPeriodStart_);
    }

    /**
     * @notice Books a revenue line's revenue for a period and subtracts it from the line's
     *         allowance. A zero report only advances the period. A report is final, a later
     *         report can only add to the cumulative.
     * @param  lineId_      Added revenue line.
     * @param  periodStart_ Start of the period, equal to the line's `lastReportedPeriodEnd`.
     * @param  periodEnd_   End of the period, after `periodStart_` and at or before the block
     *                      timestamp.
     * @param  revenueUSD_  Revenue of the period, at most the line's allowance. See
     *                      `setRevenueAllowance`.
     */
    function reportRevenue(
        bytes32 lineId_,
        uint64 periodStart_,
        uint64 periodEnd_,
        uint128 revenueUSD_
    ) external onlyRole(REPORTER_ROLE) {
        if (periodEnd_ <= periodStart_) {
            revert PeriodEndNotAfterPeriodStart(periodEnd_, periodStart_);
        }
        if (periodEnd_ > block.timestamp) {
            revert PeriodEndInFuture(periodEnd_);
        }

        RevenueLine storage line = _getRevenueLine(lineId_);

        uint64 lastReportedPeriodEnd = line.lastReportedPeriodEnd;
        if (periodStart_ != lastReportedPeriodEnd) {
            revert PeriodStartMismatch(periodStart_, lastReportedPeriodEnd);
        }

        uint64 allowanceExpiresAt = line.allowanceExpiresAt;
        if (allowanceExpiresAt == 0) {
            revert NoAllowance(lineId_);
        }
        if (block.timestamp > allowanceExpiresAt) {
            revert AllowanceExpired(allowanceExpiresAt);
        }

        uint128 allowanceUSD = line.allowanceUSD;
        if (revenueUSD_ > allowanceUSD) {
            revert RevenueExceedsAllowance(revenueUSD_, allowanceUSD);
        }

        line.allowanceUSD = allowanceUSD - revenueUSD_;
        line.lastReportedPeriodEnd = periodEnd_;
        line.cumulativeRevenueUSD += revenueUSD_;

        _addRevenueUSD(revenueUSD_);

        emit RevenueReported(lineId_, periodStart_, periodEnd_, revenueUSD_);
    }

    /**
     * @notice Grants a revenue line the revenue it may book in reports landing at or before
     *         `allowanceExpiresAt_`, replacing what remains of the previous allowance. A report
     *         landing after the deadline reverts, so set it with margin past the last expected
     *         report.
     * @param  lineId_             Added revenue line.
     * @param  allowanceUSD_       Revenue the line may book, in 1e18-scaled USD.
     * @param  allowanceExpiresAt_ Last block timestamp a report of the line lands at, after the
     *                             block timestamp.
     */
    function setRevenueAllowance(
        bytes32 lineId_,
        uint128 allowanceUSD_,
        uint64 allowanceExpiresAt_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (allowanceExpiresAt_ <= block.timestamp) {
            revert InvalidAllowanceExpiresAt(allowanceExpiresAt_);
        }

        RevenueLine storage line = _getRevenueLine(lineId_);
        line.allowanceUSD = allowanceUSD_;
        line.allowanceExpiresAt = allowanceExpiresAt_;

        emit RevenueAllowanceSet(lineId_, allowanceUSD_, allowanceExpiresAt_);
    }

    /*//////////////////////////////////////////////////////////////
                        EXTERNAL VIEW FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    /// @notice All revenue lines with their state, in the order they were added.
    function getRevenueLines() external view returns (RevenueLine[] memory lines) {
        lines = new RevenueLine[](_revenueLineIds.length);
        for (uint256 i; i < lines.length; ++i) {
            lines[i] = revenueLines[_revenueLineIds[i]];
        }
    }

    /// @notice ERC165: `RevenueSource` interfaces plus access control ones.
    function supportsInterface(
        bytes4 interfaceId_
    ) public view override(RevenueSource, AccessControlEnumerable) returns (bool) {
        return
            RevenueSource.supportsInterface(interfaceId_) ||
            AccessControlEnumerable.supportsInterface(interfaceId_);
    }

    /*//////////////////////////////////////////////////////////////
                           INTERNAL FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Validates and adds a revenue line, shared by the constructor and `addRevenueLine`.
     * @param  lineId_             New revenue line.
     * @param  initialPeriodStart_ Start of the first period, at or before the block timestamp.
     */
    function _addRevenueLine(bytes32 lineId_, uint64 initialPeriodStart_) internal {
        if (lineId_ == bytes32(0)) {
            revert InvalidRevenueLineId();
        }
        if (initialPeriodStart_ == 0 || initialPeriodStart_ > block.timestamp) {
            revert InvalidInitialPeriodStart(initialPeriodStart_);
        }

        RevenueLine storage line = revenueLines[lineId_];
        if (line.lastReportedPeriodEnd != 0) {
            revert RevenueLineAlreadyExists(lineId_);
        }

        line.lineId = lineId_;
        line.lastReportedPeriodEnd = initialPeriodStart_;
        _revenueLineIds.push(lineId_);

        emit RevenueLineAdded(lineId_, initialPeriodStart_);
    }

    /*//////////////////////////////////////////////////////////////
                        INTERNAL VIEW FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Returns an added revenue line's state.
     * @param  lineId_ Added revenue line, reverts with `UnknownRevenueLine` for any other.
     * @return line    Storage reference to the line.
     */
    function _getRevenueLine(bytes32 lineId_) internal view returns (RevenueLine storage line) {
        line = revenueLines[lineId_];
        if (line.lastReportedPeriodEnd == 0) {
            revert UnknownRevenueLine(lineId_);
        }
    }
}
