import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Scroll'>> = {
  title: 'Gen UI/Scroll',
  tags: ['autodocs'],
  ...genUiMeta('Scroll', (scroll) => {
    const reports = Array.from({ length: 12 }, (_, index) => ({
      type: 'Button' as const,
      id: 'report' + index,
      props: { label: 'Report ' + (index + 1), message: 'Read report ' + (index + 1) }
    }))
    return [{ ...scroll, children: reports.map((report) => report.id) }, ...reports]
  })
}

export default meta
export const Default: StoryObj<typeof meta> = {}
