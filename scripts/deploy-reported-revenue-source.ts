import { assert } from 'chai'
import { ethers, network } from 'hardhat'

import fmt from '../utils/format'
import { confirmOrAbort } from '../utils/prompt'
import { getDeployer, saveDeployment, verify, waitForDeployment } from '../utils/deployment'
import { ReportedRevenueSource__factory } from '../typechain-types'
import { ARAGON_VOTING_ADDRESS, REPORTED_REVENUE_LINES } from './nest-parameters'

const ADMIN = ARAGON_VOTING_ADDRESS
const NOW = BigInt(Math.floor(Date.now() / 1000))

assert(ethers.isAddress(ADMIN), 'ADMIN is not a valid address')
REPORTED_REVENUE_LINES.forEach(({ name, initialPeriodStart }) => {
  assert(initialPeriodStart > 0n, `${name} initial period start is not set`)
  assert(initialPeriodStart <= NOW, `${name} initial period start is in the future`)
})

// encodeBytes32String throws on a name over 31 bytes.
const INITIAL_REVENUE_LINES = REPORTED_REVENUE_LINES.map(({ name, initialPeriodStart }) => ({
  lineId: ethers.encodeBytes32String(name),
  initialPeriodStart,
}))

async function main() {
  // prettier-ignore
  console.log(
    `Preparing for ${fmt.name('ReportedRevenueSource')} deployment on "${fmt.network(network.name)}" network...\n`
  )

  const deployer = await getDeployer()

  console.log(`Deployment parameters:`)
  console.log(`  * ${fmt.name('Admin')} address: ${fmt.value(ADMIN)}`)
  for (const { name, initialPeriodStart } of REPORTED_REVENUE_LINES) {
    console.log(`  * ${fmt.name(name)} revenue line:`)
    const startDate = new Date(Number(initialPeriodStart) * 1000).toISOString()
    console.log(`    initial period start: ${fmt.value(initialPeriodStart)} (${startDate})`)
  }
  console.log(`  Lines report nothing until the admin grants an allowance.`)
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
