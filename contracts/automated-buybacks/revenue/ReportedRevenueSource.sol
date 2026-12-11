// SPDX-FileCopyrightText: 2026 Lido <info@lido.fi>
// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.23;

import {AccessControlEnumerable} from "@openzeppelin/contracts/access/AccessControlEnumerable.sol";
import {RevenueSource} from "./RevenueSource.sol";

/**
 * @title ReportedRevenueSource
 * @notice Counts revenue that never reaches the treasury onchain. Revenue is
 *         reported per revenue line and period, capped by the line's daily ceiling.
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
     * @notice Reporting state of a revenue line.
     * @param  lineId                Revenue line ID.
     * @param  maxDailyRevenueUSD    Ceiling per day of a reported period.
     * @param  lastReportedPeriodEnd Start of the next report.
     * @param  cumulativeRevenueUSD  Revenue reported for the line so far.
     */
    struct RevenueLine {
        bytes32 lineId;
        uint256 maxDailyRevenueUSD;
        uint256 lastReportedPeriodEnd;
        uint256 cumulativeRevenueUSD;
    }

    /// @notice Constructor input for a revenue line.
    struct InitialRevenueLine {
        bytes32 lineId;
        uint256 maxDailyRevenueUSD;
        uint256 initialPeriodStart;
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

    event RevenueLineAdded(
        bytes32 indexed lineId,
        uint256 maxDailyRevenueUSD,
        uint256 initialPeriodStart
    );
    event RevenueReported(
        bytes32 indexed lineId,
        uint256 periodStart,
        uint256 periodEnd,
        uint256 revenueUSD
    );
    event MaxDailyRevenueUSDSet(
        bytes32 indexed lineId,
        uint256 maxDailyRevenueUSD,
        uint256 periodStart
    );

    /*//////////////////////////////////////////////////////////////
                                ERRORS
    //////////////////////////////////////////////////////////////*/

    error InvalidAdminAddress();
    error InvalidInitialPeriodStart(uint256 initialPeriodStart);
    error RevenueLineAlreadyExists(bytes32 lineId);
    error UnknownRevenueLine(bytes32 lineId);
    error PeriodStartMismatch(uint256 periodStart, uint256 lastReportedPeriodEnd);
    error PeriodEndNotAfterPeriodStart(uint256 periodEnd, uint256 periodStart);
    error PeriodEndInFuture(uint256 periodEnd);
    error RevenueExceedsLimit(uint256 revenueUSD, uint256 limitUSD);

    /*//////////////////////////////////////////////////////////////
                              CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    /**
     * @param  admin_               Non-zero `DEFAULT_ADMIN_ROLE` address.
     * @param  initialRevenueLines_ Revenue lines to add, checked as in `addRevenueLine`.
     */
    constructor(address admin_, InitialRevenueLine[] memory initialRevenueLines_) {
        if (admin_ == address(0)) {
            revert InvalidAdminAddress();
        }

        _grantRole(DEFAULT_ADMIN_ROLE, admin_);

        for (uint256 i; i < initialRevenueLines_.length; ++i) {
            InitialRevenueLine memory initialRevenueLine = initialRevenueLines_[i];
            _addRevenueLine(
                initialRevenueLine.lineId,
                initialRevenueLine.maxDailyRevenueUSD,
                initialRevenueLine.initialPeriodStart
            );
        }
    }

    /*//////////////////////////////////////////////////////////////
                           EXTERNAL FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    /**
     * @notice Adds a revenue line. Its first report may cover time before it was added, within
     *         the ceiling. Lines cannot be removed; a zero ceiling stops one.
     * @param  lineId_             New revenue line.
     * @param  maxDailyRevenueUSD_ Ceiling per day.
     * @param  initialPeriodStart_ Start of the first period. Non-zero, not in the future.
     */
    function addRevenueLine(
        bytes32 lineId_,
        uint256 maxDailyRevenueUSD_,
        uint256 initialPeriodStart_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _addRevenueLine(lineId_, maxDailyRevenueUSD_, initialPeriodStart_);
    }

    /**
     * @notice Books a revenue line's revenue for a period. A zero report only advances the period.
     * @param  lineId_      Added revenue line.
     * @param  periodStart_ Must equal the line's `lastReportedPeriodEnd`.
     * @param  periodEnd_   After `periodStart_`, not in the future.
     * @param  revenueUSD_  At most the line's ceiling per day of the period.
     */
    function reportRevenue(
        bytes32 lineId_,
        uint256 periodStart_,
        uint256 periodEnd_,
        uint256 revenueUSD_
    ) external onlyRole(REPORTER_ROLE) {
        RevenueLine storage line = _getRevenueLine(lineId_);

        uint256 periodStart = line.lastReportedPeriodEnd;
        if (periodStart_ != periodStart) {
            revert PeriodStartMismatch(periodStart_, periodStart);
        }
        if (periodEnd_ <= periodStart) {
            revert PeriodEndNotAfterPeriodStart(periodEnd_, periodStart);
        }
        if (periodEnd_ > block.timestamp) {
            revert PeriodEndInFuture(periodEnd_);
        }

        uint256 limitUSD = (line.maxDailyRevenueUSD * (periodEnd_ - periodStart)) / 1 days;
        if (revenueUSD_ > limitUSD) {
            revert RevenueExceedsLimit(revenueUSD_, limitUSD);
        }

        line.lastReportedPeriodEnd = periodEnd_;
        line.cumulativeRevenueUSD += revenueUSD_;

        _addRevenueUSD(revenueUSD_);

        emit RevenueReported(lineId_, periodStart, periodEnd_, revenueUSD_);
    }

    /**
     * @notice Sets a revenue line's ceiling and restarts its period now. Unreported time is
     *         forfeited and pending reports for the line revert.
     * @param  lineId_             Added revenue line.
     * @param  maxDailyRevenueUSD_ New ceiling per day.
     */
    function setMaxDailyRevenueUSD(
        bytes32 lineId_,
        uint256 maxDailyRevenueUSD_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        RevenueLine storage line = _getRevenueLine(lineId_);

        line.maxDailyRevenueUSD = maxDailyRevenueUSD_;
        line.lastReportedPeriodEnd = block.timestamp;

        emit MaxDailyRevenueUSDSet(lineId_, maxDailyRevenueUSD_, block.timestamp);
    }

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

    /// @notice See `addRevenueLine`.
    function _addRevenueLine(
        bytes32 lineId_,
        uint256 maxDailyRevenueUSD_,
        uint256 initialPeriodStart_
    ) internal {
        RevenueLine storage line = revenueLines[lineId_];
        if (line.lastReportedPeriodEnd != 0) {
            revert RevenueLineAlreadyExists(lineId_);
        }
        if (initialPeriodStart_ == 0 || initialPeriodStart_ > block.timestamp) {
            revert InvalidInitialPeriodStart(initialPeriodStart_);
        }

        line.lineId = lineId_;
        line.maxDailyRevenueUSD = maxDailyRevenueUSD_;
        line.lastReportedPeriodEnd = initialPeriodStart_;
        _revenueLineIds.push(lineId_);

        emit RevenueLineAdded(lineId_, maxDailyRevenueUSD_, initialPeriodStart_);
    }

    /// @notice Returns an added revenue line's state. Reverts with `UnknownRevenueLine` otherwise.
    function _getRevenueLine(bytes32 lineId_) internal view returns (RevenueLine storage line) {
        line = revenueLines[lineId_];
        if (line.lastReportedPeriodEnd == 0) {
            revert UnknownRevenueLine(lineId_);
        }
    }
}
