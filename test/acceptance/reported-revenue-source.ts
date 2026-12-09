import { ethers } from 'hardhat'
import { expect } from 'chai'
import { DEFAULT_ADMIN_ROLE } from '../helpers/buyback-executor'
import {
  ARAGON_VOTING_ADDRESS,
  EASY_TRACK_EVM_SCRIPT_EXECUTOR_ADDRESS,
  REPORTED_REVENUE_LINES,
} from '../../scripts/nest-parameters'

// Fill this from the deployment under review before running. An empty address skips the suite.
const REPORTED_REVENUE_SOURCE_ADDRESS: string = ''

const REPORTER_ROLE = ethers.id('Buybacks.ReportedRevenueSource.REPORTER_ROLE')

const getRevenueSource = () =>
  ethers.getContractAt('ReportedRevenueSource', REPORTED_REVENUE_SOURCE_ADDRESS)

describe('ReportedRevenueSource: acceptance', function () {
  it('should grant DEFAULT_ADMIN_ROLE to Aragon Voting alone', async function () {
    if (REPORTED_REVENUE_SOURCE_ADDRESS === '') this.skip()

    const revenueSource = await getRevenueSource()

    expect(await revenueSource.getRoleMemberCount(DEFAULT_ADMIN_ROLE)).to.equal(1n)
    expect(await revenueSource.getRoleMember(DEFAULT_ADMIN_ROLE, 0n)).to.hexEqual(
      ARAGON_VOTING_ADDRESS
    )
  })

  it('should grant REPORTER_ROLE to nobody or to the Easy Track EVMScriptExecutor alone', async function () {
    if (REPORTED_REVENUE_SOURCE_ADDRESS === '') this.skip()

    const revenueSource = await getRevenueSource()

    const reporterCount = await revenueSource.getRoleMemberCount(REPORTER_ROLE)
    expect(reporterCount).to.be.lte(1n)
    if (reporterCount === 1n) {
      expect(await revenueSource.getRoleMember(REPORTER_ROLE, 0n)).to.hexEqual(
        EASY_TRACK_EVM_SCRIPT_EXECUTOR_ADDRESS
      )
    }
  })

  it('should hold a zero cumulative before the registering vote', async function () {
    if (REPORTED_REVENUE_SOURCE_ADDRESS === '') this.skip()

    const revenueSource = await getRevenueSource()

    expect(await revenueSource.getCumulativeRevenueUSD()).to.equal(0n)
  })

  it('should hold exactly the configured revenue lines, in order', async function () {
    if (REPORTED_REVENUE_SOURCE_ADDRESS === '') this.skip()

    const revenueSource = await getRevenueSource()
    const lines = await revenueSource.getRevenueLines()

    expect(lines.length).to.equal(REPORTED_REVENUE_LINES.length)
    REPORTED_REVENUE_LINES.forEach(({ name }, i) => {
      expect(lines[i].lineId).to.equal(ethers.encodeBytes32String(name))
    })
  })

  for (const { name, maxDailyRevenueUSD, initialPeriodStart } of REPORTED_REVENUE_LINES) {
    it(`should hold the ${name} revenue line with its ceiling, initial period start and a zero cumulative`, async function () {
      if (REPORTED_REVENUE_SOURCE_ADDRESS === '') this.skip()

      const revenueSource = await getRevenueSource()
      const line = await revenueSource.revenueLines(ethers.encodeBytes32String(name))

      expect(line.maxDailyRevenueUSD).to.equal(maxDailyRevenueUSD)
      expect(line.lastReportedPeriodEnd).to.equal(initialPeriodStart)
      expect(line.cumulativeRevenueUSD).to.equal(0n)
    })
  }
})
