import { assert } from 'chai'
import { ethers, network } from 'hardhat'

import fmt from '../utils/format'
import { confirmOrAbort } from '../utils/prompt'
import { getDeployer, saveDeployment, verify, waitForDeployment } from '../utils/deployment'
import { ReportedRevenueSource__factory } from '../typechain-types'
import { ARAGON_VOTING_ADDRESS, REPORTED_REVENUE_LINES } from './nest-parameters'

const ADMIN = ARAGON_VOTING_ADDRESS

assert(ethers.isAddress(ADMIN), 'ADMIN is not a valid address')
REPORTED_REVENUE_LINES.forEach(({ name, maxDailyRevenueUSD, initialPeriodStart }) => {
  assert(maxDailyRevenueUSD > 0n, `${name} max daily revenue is not set`)
  assert(initialPeriodStart > 0n, `${name} initial period start is not set`)
})

// encodeBytes32String throws on a name over 31 bytes.
const INITIAL_REVENUE_LINES = REPORTED_REVENUE_LINES.map(
  ({ name, maxDailyRevenueUSD, initialPeriodStart }) => ({
    lineId: ethers.encodeBytes32String(name),
    maxDailyRevenueUSD,
    initialPeriodStart,
  })
)

async function main() {
  // prettier-ignore
  console.log(
    `Preparing for ${fmt.name('ReportedRevenueSource')} deployment on "${fmt.network(network.name)}" network...\n`
  )

  const deployer = await getDeployer()

  console.log(`Deployment parameters:`)
  console.log(`  * ${fmt.name('Admin')} address: ${fmt.value(ADMIN)}`)
  for (const { name, maxDailyRevenueUSD, initialPeriodStart } of REPORTED_REVENUE_LINES) {
    console.log(`  * ${fmt.name(name)} revenue line:`)
    console.log(`    max daily revenue: ${fmt.value(ethers.formatEther(maxDailyRevenueUSD))} USD`)
    const startDate = new Date(Number(initialPeriodStart) * 1000).toISOString()
    console.log(`    initial period start: ${fmt.value(initialPeriodStart)} (${startDate})`)
  }
  console.log()

  await confirmOrAbort('Proceed?')

  const constructorArgs = [ADMIN, INITIAL_REVENUE_LINES] as const

  const reportedRevenueSource = await new ReportedRevenueSource__factory(deployer).deploy(
    ...constructorArgs
  )

  const receipt = await waitForDeployment(reportedRevenueSource.deploymentTransaction()!)
  const reportedRevenueSourceAddress = await reportedRevenueSource.getAddress()

  // prettier-ignore
  console.log(
    `The ${fmt.name('ReportedRevenueSource')} contract was deployed successfully: ${fmt.address(reportedRevenueSourceAddress)}\n`
  )

  saveDeployment('reportedRevenueSource', {
    contract: 'contracts/automated-buybacks/revenue/ReportedRevenueSource.sol',
    address: reportedRevenueSourceAddress,
    deployTx: receipt.hash,
    constructorArgs: [...constructorArgs],
  })

  if (!['localhost', 'hardhat'].includes(network.name)) {
    await verify(reportedRevenueSourceAddress, [...constructorArgs], receipt)
  } else {
    console.log(`Deployed on the local hardhat network, verification is skipped.`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
