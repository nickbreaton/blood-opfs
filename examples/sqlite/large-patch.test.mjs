// Run against the built console with Playwright and a JSPI-capable browser.
// Pass the URL of the locally served console as the first argument.
import {chromium} from 'playwright'
import assert from 'node:assert/strict'

const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.goto(process.argv[2])
  await page.locator('#workspace').waitFor({timeout: 60000})
  const sql = page.locator('#sql')
  const value = 'a'.repeat(8192)
  await sql.fill(`SELECT '${value}' AS answer`)
  await sql.press('Enter')
  await page.getByRole('cell', {name: value, exact: true}).waitFor()
  await sql.fill('SELECT 42 AS answer')
  assert.equal(await page.locator('tbody td').innerText(), value)
  await sql.press('Enter')
  await page.getByRole('cell', {name: '42', exact: true}).waitFor()
} finally {
  await browser.close()
}
