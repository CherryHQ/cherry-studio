import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { openSkillsLibrary } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const SKILLS_TITLE = en['settings.skills.title']
const NO_SKILLS = en['extensions.install.skill.no_skills']
const NO_SKILLS_MCP_ONLY = en['extensions.install.skill.no_skills_mcp_only']
const REVIEW_SKILL_TITLE = en['extensions.install.skill.review_title']
const REVIEW_SKILL_DESCRIPTION = en['extensions.install.skill.review_description']
const REVIEW_PLUGIN_TITLE = en['settings.plugins.installReviewTitle']
const REVIEW_PLUGIN_DESCRIPTION = en['settings.plugins.installReviewDescription']
const ADD = en['common.add']
const LOCAL_FOLDER = en['settings.plugins.sourceLocalFolder']
const PREVIEW = en['settings.plugins.previewInstall']
const BACK = en['common.back']
const CANCEL = en['common.cancel']
const INSTALL = en['settings.plugins.confirmInstall']
const SKILLS_SECTION = en['settings.plugins.skillsSection'].replace('{{count}}', '1')
const MCP_SERVERS_SECTION = en['settings.plugins.mcpServersSection'].replace('{{count}}', '1')
/** Loopback address that is never requested: the preview only stages the package. */
const LOOPBACK_URL = 'http://127.0.0.1:18793/mcp'

/** Package ids double as plugin.json names and SKILL.md frontmatter names, so each preview stays unique. */
const MCP_ONLY_ID = 'mp234-mcp-only'
const EMPTY_PLUGIN_ID = 'mp234-empty-plugin'
const STANDALONE_SKILL_ID = 'mp234-standalone-skill'
const PLUGIN_WITH_SKILL_ID = 'mp234-plugin-with-skill'

const skillMarkdown = (name: string, description: string) =>
  ['---', `name: ${name}`, `description: ${description}`, '---', '', `# ${name}`, ''].join('\n')

/** Four local packages the Skills install entry previews differently; none of them is installed. */
async function writePackages(root: string): Promise<void> {
  await mkdir(join(root, MCP_ONLY_ID), { recursive: true })
  await writeFile(
    join(root, MCP_ONLY_ID, '.mcp.json'),
    JSON.stringify({ mcpServers: { loopback: { type: 'streamableHttp', url: LOOPBACK_URL } } })
  )
  await mkdir(join(root, EMPTY_PLUGIN_ID), { recursive: true })
  await writeFile(
    join(root, EMPTY_PLUGIN_ID, 'plugin.json'),
    JSON.stringify({ name: EMPTY_PLUGIN_ID, version: '1.0.0', description: 'Manifest without skills or MCP servers' })
  )
  await mkdir(join(root, STANDALONE_SKILL_ID), { recursive: true })
  await writeFile(
    join(root, STANDALONE_SKILL_ID, 'SKILL.md'),
    skillMarkdown(STANDALONE_SKILL_ID, 'Standalone skill package for the Skills install dialog check.')
  )
  const greet = join(root, PLUGIN_WITH_SKILL_ID, 'skills', 'greet')
  await mkdir(greet, { recursive: true })
  await writeFile(
    join(root, PLUGIN_WITH_SKILL_ID, 'plugin.json'),
    JSON.stringify({ name: PLUGIN_WITH_SKILL_ID, version: '1.0.0', description: 'Plugin manifest with one skill' })
  )
  await writeFile(join(greet, 'SKILL.md'), skillMarkdown('greet', 'Greeting skill bundled by the plugin fixture.'))
}

/**
 * MP-234: the Skills install entry (Add → Install from link or file) explains a package without SKILL.md in the
 * dialog header instead of offering the normal review: the title is the Skills heading, the description is a
 * destructive alert that names the MCP-only case and points to Plugins, and Install stays disabled. Packages
 * that do contain a skill keep the regular review header.
 */
export async function skillInstallMissingSkillsHeader(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Four local packages are written under the run fixtures directory and previewed through the real Skills ' +
      'install dialog (plugin.install.preview). No package is installed, no MCP server is started and no model, ' +
      'account or external service is involved; every assertion reads the dialog DOM.'
  })
  const root = join(app.paths.fixtures, 'mp-234-skills-install')
  const dialog = page.getByTestId('install-extension-dialog')
  const header = dialog.locator('[data-slot="dialog-header"]')
  const description = dialog.locator('[data-slot="dialog-description"]')
  const notice = description.and(dialog.locator('[role="alert"]'))
  const errorAlert = dialog.locator('[data-slot="alert"][role="alert"]')
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Enter a local folder and wait until its preview reaches the review step, reporting a failed preview verbatim. */
  const preview = async (directory: string) => {
    const folder = dialog.getByRole('textbox', { name: LOCAL_FOLDER, exact: true })
    await expect(folder).toBeVisible()
    await folder.fill(directory)
    await dialog.getByRole('button', { name: PREVIEW, exact: true }).click()
    const back = dialog.getByRole('button', { name: BACK, exact: true })
    await expect
      .poll(
        async () =>
          (await back.isVisible())
            ? 'review'
            : (await errorAlert.count())
              ? ((await errorAlert.textContent()) ?? 'error')
              : 'loading',
        {
          timeout: 60_000,
          message: `Preview of ${directory} must reach the review step`
        }
      )
      .toBe('review')
  }
  const expectBlockedHeader = async (message: string) => {
    await expect(dialog, 'the blocked preview is the Skills install dialog').toHaveAccessibleName(SKILLS_TITLE)
    await expect(dialog).toHaveAccessibleDescription(message)
    await expect(dialog.getByRole('heading', { name: SKILLS_TITLE, level: 2 })).toBeVisible()
    // The explanation replaces the review header: it is the dialog description inside the header, not a footer alert.
    await expect(header).toContainText(message)
    await expect(notice).toBeVisible()
    await expect(notice).toHaveText(message)
    await expect(notice).toHaveClass(/\btext-destructive\b/)
    await expect(notice).not.toHaveClass(/\btext-muted-foreground\b/)
    const colors = await notice.evaluate((element) => {
      const read = (className: string) => {
        const probe = document.createElement('span')
        probe.className = className
        element.parentElement?.appendChild(probe)
        const color = getComputedStyle(probe).color
        probe.remove()
        return color
      }
      return {
        applied: getComputedStyle(element).color,
        destructive: read('text-destructive'),
        muted: read('text-muted-foreground')
      }
    })
    expect(colors.destructive, 'the theme must define a destructive color distinct from muted text').not.toBe(
      colors.muted
    )
    expect(colors.applied, 'the notice is painted in the destructive color').toBe(colors.destructive)
    await expect(dialog.getByText(NO_SKILLS, { exact: true })).toHaveCount(message === NO_SKILLS ? 1 : 0)
    await expect(dialog.getByText(NO_SKILLS_MCP_ONLY, { exact: true })).toHaveCount(
      message === NO_SKILLS_MCP_ONLY ? 1 : 0
    )
    for (const review of [REVIEW_SKILL_TITLE, REVIEW_PLUGIN_TITLE, REVIEW_SKILL_DESCRIPTION, REVIEW_PLUGIN_DESCRIPTION])
      await expect(dialog.getByText(review, { exact: true })).toHaveCount(0)
    await expect(errorAlert, 'the block is not reported as a bottom error alert').toHaveCount(0)
    await expect(dialog.getByRole('button', { name: INSTALL, exact: true })).toBeDisabled()
  }
  const expectReviewHeader = async (title: string, text: string) => {
    await expect(dialog, 'a package with a skill keeps its review header').toHaveAccessibleName(title)
    await expect(dialog).toHaveAccessibleDescription(text)
    await expect(dialog.getByRole('heading', { name: title, level: 2 })).toBeVisible()
    await expect(description).toHaveText(text)
    await expect(notice, 'a valid package shows no destructive alert').toHaveCount(0)
    await expect(dialog.getByText(/does not contain any skills/i)).toHaveCount(0)
    await expect(dialog.getByText(SKILLS_SECTION, { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: INSTALL, exact: true })).toBeEnabled()
  }
  await writePackages(root)
  let bodyFailed = true
  try {
    await test.step('1) The Skills install entry previews an MCP-only package', async () => {
      const library = await openSkillsLibrary(page)
      await library.getByRole('button', { name: ADD, exact: true }).click()
      await page.getByRole('menuitem', { name: /^Install from link or file\b/ }).click()
      await expect(dialog).toBeVisible()
      await dialog.getByRole('tab', { name: LOCAL_FOLDER, exact: true }).click()
      await preview(join(root, MCP_ONLY_ID))
    })

    await test.step('2) The header names the missing skills and directs the MCP-only package to Plugins', async () => {
      await expectBlockedHeader(NO_SKILLS_MCP_ONLY)
      await expect(dialog.getByText(MCP_SERVERS_SECTION, { exact: true })).toBeVisible()
      const [noticeBox, serversBox] = await Promise.all([
        notice.boundingBox(),
        dialog.getByText(MCP_SERVERS_SECTION, { exact: true }).boundingBox()
      ])
      expect(noticeBox, 'the notice is laid out').not.toBeNull()
      expect(serversBox, 'the MCP server summary is laid out').not.toBeNull()
      expect(
        noticeBox!.y + noticeBox!.height,
        'the explanation sits above the package summary, in the header'
      ).toBeLessThanOrEqual(serversBox!.y)
      await screenshot('MP-234 MCP-only package explained in the Skills dialog header')
    })

    await test.step('3) A package without skills or MCP servers gets the general explanation', async () => {
      await dialog.getByRole('button', { name: BACK, exact: true }).click()
      await expect(dialog.getByRole('button', { name: PREVIEW, exact: true })).toBeVisible()
      await preview(join(root, EMPTY_PLUGIN_ID))
      await expectBlockedHeader(NO_SKILLS)
      await expect(dialog.getByText(MCP_SERVERS_SECTION, { exact: true })).toHaveCount(0)
      await screenshot('MP-234 package without skills explained in the Skills dialog header')
    })

    await test.step('4) Packages with a skill keep the review header and an enabled Install', async () => {
      await dialog.getByRole('button', { name: BACK, exact: true }).click()
      await expect(dialog.getByRole('button', { name: PREVIEW, exact: true })).toBeVisible()
      await preview(join(root, STANDALONE_SKILL_ID))
      await expectReviewHeader(REVIEW_SKILL_TITLE, REVIEW_SKILL_DESCRIPTION)
      await screenshot('MP-234 standalone skill keeps the review header')

      await dialog.getByRole('button', { name: BACK, exact: true }).click()
      await expect(dialog.getByRole('button', { name: PREVIEW, exact: true })).toBeVisible()
      await preview(join(root, PLUGIN_WITH_SKILL_ID))
      await expectReviewHeader(REVIEW_PLUGIN_TITLE, REVIEW_PLUGIN_DESCRIPTION)
      await screenshot('MP-234 plugin with a skill keeps the review header')
    })

    await test.step('5) Cancel closes the dialog without installing', async () => {
      await dialog.getByRole('button', { name: CANCEL, exact: true }).click()
      await expect(dialog).toBeHidden()
    })
    bodyFailed = false
  } finally {
    // Best effort: a failure leaves the dialog open with a staged preview; closing it cancels that preview.
    try {
      if (await dialog.isVisible().catch(() => false)) {
        await dialog.getByRole('button', { name: CANCEL, exact: true }).click()
        await expect(dialog).toBeHidden()
      }
      await rm(root, { recursive: true, force: true })
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-234 cleanup after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
